//! One bounded walk per catalog, incremental tag reads, short transactions.
use super::*;
use crate::{models::now_ms, modules::files::file_kind_from_name};
use sqlx::{QueryBuilder, Sqlite};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    sync::{Arc, Mutex},
    time::{Duration, Instant, UNIX_EPOCH},
};
use tokio::sync::mpsc;

#[derive(Clone, Default)]
pub struct Scan(Arc<Mutex<Status>>);

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub running: bool,
    pub scanned: u64,
    pub updated: u64,
    pub skipped: u64,
    pub error: Option<String>,
    #[serde(skip)]
    cancel: CancellationToken,
}

impl Scan {
    fn with<T>(&self, f: impl FnOnce(&mut Status) -> T) -> T {
        f(&mut self.0.lock().unwrap_or_else(|e| e.into_inner()))
    }

    pub fn status(&self) -> Status {
        self.with(|s| s.clone())
    }
    pub fn stop(&self) {
        self.with(|s| s.cancel.cancel())
    }

    pub fn start(&self, service: AppService, only: Option<String>) -> Result<Status> {
        let status = self.with(|s| {
            if s.running {
                return Err(CoreError::conflict("正在扫描音乐目录"));
            }
            *s = Status {
                running: true,
                cancel: service.music_shutdown().child_token(),
                ..Default::default()
            };
            Ok(s.clone())
        })?;
        let worker = self.clone();
        let cancel = status.cancel.clone();
        tokio::spawn(async move {
            let result = worker.walk(&service, only, &cancel).await;
            worker.with(|s| {
                s.running = false;
                s.error = if cancel.is_cancelled() {
                    Some("已停止更新，现有曲目已保留".into())
                } else {
                    result.err().map(|e| match e {
                        CoreError::NotFound(s)
                        | CoreError::Forbidden(s)
                        | CoreError::BadRequest(s)
                        | CoreError::Conflict(s) => s,
                        _ => "扫描遇到错误，请检查目录后重试".into(),
                    })
                };
            });
            service.publish("music");
        });
        Ok(status)
    }

    async fn walk(
        &self,
        service: &AppService,
        only: Option<String>,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let folders = service.music_collection(true).await?.folders;
        for f in folders {
            if cancel.is_cancelled() {
                break;
            }
            if !f.available || only.as_ref().is_some_and(|id| id != &f.id) {
                continue;
            }
            let ctx = service.access_context(AccessScope::Remote);
            let logical = f.path.clone();
            let dir = tokio::task::spawn_blocking(move || access::resolve_dir_path(&ctx, &logical))
                .await
                .map_err(|_| error("无法读取音乐目录"))?;
            let Ok(dir) = dir else {
                self.with(|s| s.skipped += 1);
                continue;
            };
            let Some(path) = dir.canonical else { continue };
            let prev: Vec<(String, i64, i64, i64)> = sqlx::query_as(
                "SELECT path,id,modified,size FROM music_tracks
                WHERE root_id=(SELECT id FROM active_root) AND folder=? LIMIT 250001",
            )
            .bind(&f.id)
            .fetch_all(service.pool())
            .await?;
            if prev.len() > 250000 {
                return Err(error("单个目录超过 25 万首，请拆分目录"));
            }
            let old = prev
                .into_iter()
                .map(|(p, id, m, s)| (p, (id, m, s)))
                .collect();
            let (tx, mut rx) = mpsc::channel(3);
            let worker = self.clone();
            let token = cancel.clone();
            let handle = tokio::task::spawn_blocking(move || {
                worker.scan_folder(path, dir.logical, old, token, tx)
            });
            while let Some(rows) = rx.recv().await {
                if cancel.is_cancelled() {
                    break;
                }
                let count = rows.len();
                service.save_music_batch(Some(&f.id), rows).await?;
                self.with(|s| s.updated += count as u64);
                tokio::task::yield_now().await;
            }
            drop(rx);
            let stale = handle.await.map_err(|_| error("更新音乐目录失败"))??;
            if cancel.is_cancelled() {
                break;
            }
            if let Some(ids) = stale {
                for chunk in ids.chunks(100) {
                    if cancel.is_cancelled() {
                        return Ok(());
                    }
                    let mut sql=QueryBuilder::<Sqlite>::new("DELETE FROM music_tracks WHERE root_id=(SELECT id FROM active_root) AND folder=");
                    sql.push_bind(&f.id).push(" AND id IN (");
                    sql.push_bind(chunk[0]);
                    for id in &chunk[1..] {
                        sql.push(",").push_bind(*id);
                    }
                    sql.push(")").build().execute(service.pool()).await?;
                }
                sqlx::query("UPDATE music_folders SET scanned=? WHERE root_id=(SELECT id FROM active_root) AND id=?")
                    .bind(now_ms()).bind(&f.id).execute(service.pool()).await?;
            }
        }
        Ok(())
    }

    fn scan_folder(
        &self,
        base: PathBuf,
        name: String,
        mut old: HashMap<String, (i64, i64, i64)>,
        cancel: CancellationToken,
        send: mpsc::Sender<Vec<Discovered>>,
    ) -> Result<Option<Vec<i64>>> {
        let mut dirs = VecDeque::from([(base.clone(), name, 0)]);
        let mut batch = Vec::new();
        let mut last = Instant::now();
        let mut partial = false;
        let mut visited = 0;
        let mut count = 0;
        while let Some((dir, prefix, depth)) = dirs.pop_front() {
            if cancel.is_cancelled() || send.is_closed() {
                return Ok(None);
            }
            let entries = match fs::read_dir(&dir) {
                Ok(v) => v,
                Err(_) => {
                    partial = true;
                    self.with(|s| s.skipped += 1);
                    continue;
                }
            };
            for entry in entries {
                if cancel.is_cancelled() || send.is_closed() {
                    return Ok(None);
                }
                visited += 1;
                if visited > 1_000_000 {
                    return Err(error("目录过大，请选择更具体的音乐文件夹"));
                }
                let Ok(entry) = entry else {
                    partial = true;
                    continue;
                };
                let Ok(name) = entry.file_name().into_string() else {
                    partial = true;
                    continue;
                };
                if name.starts_with('.') || access::reserved(&name) || name.contains('\\') {
                    continue;
                }
                let path = entry.path();
                let Ok(meta) = fs::symlink_metadata(&path) else {
                    partial = true;
                    continue;
                };
                if meta.is_symlink() {
                    continue;
                }
                #[cfg(windows)]
                if std::os::windows::fs::MetadataExt::file_attributes(&meta) & 0x400 != 0 {
                    continue;
                }
                let logical = access::join_logical(&prefix, &name);
                if meta.is_dir() {
                    if depth < 32 {
                        dirs.push_back((path, logical, depth + 1));
                    } else {
                        partial = true;
                    }
                    continue;
                }
                if !meta.is_file() || file_kind_from_name(&name) != "audio" || meta.len() == 0 {
                    continue;
                }
                count += 1;
                if count > 250000 {
                    return Err(error("单个目录超过 25 万首，请拆分目录"));
                }
                self.with(|s| s.scanned += 1);
                let stamp = modified(&meta);
                if old
                    .remove(&logical)
                    .is_some_and(|(_, m, s)| s == meta.len() as i64 && m == stamp)
                {
                    continue;
                }
                let Ok(file) = path.canonicalize() else {
                    partial = true;
                    continue;
                };
                if !file.starts_with(&base) || access::private_transfer(&file) {
                    continue;
                }
                batch.push(Discovered {
                    path: logical,
                    modified: stamp,
                    size: meta.len() as i64,
                    song: metadata::read(&file),
                });
                if batch.len() == 32 || last.elapsed() > Duration::from_millis(150) {
                    if send.blocking_send(std::mem::take(&mut batch)).is_err() {
                        return Ok(None);
                    }
                    last = Instant::now();
                }
            }
        }
        if !batch.is_empty() && send.blocking_send(batch).is_err() {
            return Ok(None);
        }
        if partial {
            self.with(|s| s.skipped += 1);
            return Ok(None);
        }
        Ok(Some(old.into_values().map(|(id, _, _)| id).collect()))
    }
}

pub(super) fn modified(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
struct Discovered {
    path: String,
    modified: i64,
    size: i64,
    song: Song,
}

impl AppService {
    pub async fn music_register_saved(&self, path: &str, info: &Song) -> Result<()> {
        if !matches!(file_kind_from_name(path).as_str(), "audio") || path.starts_with('@') {
            return Err(error("请保存到主共享目录内"));
        }
        let (path, file) = self.resolve_file_for_read(path).await?;
        let meta = tokio::fs::metadata(&file).await?;
        let mut song = tokio::task::spawn_blocking(move || metadata::read(&file))
            .await
            .map_err(|_| error("无法读取已保存音频"))?;
        if !info.title.is_empty() {
            song.title.clone_from(&info.title)
        }
        if !info.album.is_empty() {
            song.album.clone_from(&info.album)
        }
        if !info.artist.is_empty() {
            song.artist.clone_from(&info.artist)
        }
        if !info.album_artist.is_empty() {
            song.album_artist.clone_from(&info.album_artist)
        }
        if !info.recording.is_empty() {
            song.recording.clone_from(&info.recording)
        }
        self.save_music_batch(
            None,
            vec![Discovered {
                path,
                modified: modified(&meta),
                size: meta.len() as i64,
                song,
            }],
        )
        .await?;
        self.publish("music");
        Ok(())
    }

    async fn save_music_batch(&self, folder: Option<&str>, rows: Vec<Discovered>) -> Result<()> {
        if rows.is_empty() {
            return Ok(());
        }
        // Build text and pair sets before taking SQLite's single writer lock.
        let prepared = rows
            .into_iter()
            .map(|row| {
                let s = &row.song;
                let text = normalized(&format!(
                    "{} {} {} {} {}",
                    s.title,
                    s.artist,
                    s.album,
                    s.album_artist,
                    row.path.rsplit('/').next().unwrap_or("")
                ));
                let unique = text
                    .chars()
                    .zip(text.chars().skip(1).chain(std::iter::once('\0')))
                    .map(|(a, b)| pair(a, b))
                    .collect::<HashSet<_>>();
                (row, text, unique)
            })
            .collect::<Vec<_>>();
        let mut sql=QueryBuilder::<Sqlite>::new("INSERT INTO music_tracks(root_id,folder,path,size,modified,title,artist,album,album_artist,
                    duration,quality,recording,disc,number,search) ");
        sql.push_values(&prepared, |mut b, (row, text, _)| {
            let s = &row.song;
            b.push("(SELECT id FROM active_root)")
                .push_bind(folder)
                .push_bind(&row.path)
                .push_bind(row.size)
                .push_bind(row.modified)
                .push_bind(&s.title)
                .push_bind(&s.artist)
                .push_bind(&s.album)
                .push_bind(&s.album_artist)
                .push_bind(s.duration)
                .push_bind(&s.quality)
                .push_bind(&s.recording)
                .push_bind(s.disc)
                .push_bind(s.number)
                .push_bind(text);
        });
        sql.push(" ON CONFLICT(root_id,path) DO UPDATE SET folder=coalesce(excluded.folder,folder),size=excluded.size,
            modified=excluded.modified,title=excluded.title,artist=excluded.artist,album=excluded.album,
            album_artist=excluded.album_artist,duration=excluded.duration,quality=excluded.quality,recording=excluded.recording,
            disc=excluded.disc,number=excluded.number,search=excluded.search RETURNING id,path");
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        // SQLite does not guarantee RETURNING order. Match by logical path.
        let ids = sql
            .build_query_as::<(i64, String)>()
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .map(|(id, path)| (path, id))
            .collect::<HashMap<_, _>>();
        let mut clear = QueryBuilder::<Sqlite>::new("DELETE FROM music_terms WHERE track IN (");
        let mut list = clear.separated(",");
        for id in ids.values() {
            list.push_bind(id);
        }
        clear.push(")").build().execute(&mut *tx).await?;
        let mut terms = Vec::new();
        for (row, _, pairs) in prepared {
            let id = *ids
                .get(&row.path)
                .ok_or_else(|| error("索引曲目未返回编号"))?;
            terms.extend(pairs.into_iter().map(|g| (g, id)));
        }
        terms.sort_unstable();
        for chunk in terms.chunks(400) {
            let mut q = QueryBuilder::<Sqlite>::new("INSERT INTO music_terms(pair,track) ");
            q.push_values(chunk, |mut b, (g, id)| {
                b.push_bind(g).push_bind(id);
            });
            q.build().execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }
}

// Watch notifications are untrusted hints. Validate again from the current
// share and only publish a complete, stable file within the selected root.
impl AppService {
    pub(super) async fn refresh_music_file(
        &self,
        folder: &str,
        logical: &str,
        base: &Path,
        path: &Path,
    ) -> Result<bool> {
        if self.music_shutdown().is_cancelled() {
            return Ok(false);
        }
        let meta = match tokio::fs::symlink_metadata(path).await {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let deleted=sqlx::query("DELETE FROM music_tracks WHERE root_id=(SELECT id FROM active_root) AND folder=? AND path=?")
                    .bind(folder).bind(logical).execute(self.pool()).await?;
                return Ok(deleted.rows_affected() > 0);
            }
            Err(e) => return Err(e.into()),
        };
        if !meta.is_file() || meta.is_symlink() || meta.len() == 0 {
            return Ok(false);
        }
        let (_, resolved) = self.resolve_file_for_read(logical).await?;
        if !resolved.starts_with(base) || resolved != path {
            return Ok(false);
        }
        let version = (modified(&meta), meta.len() as i64);
        let old:Option<(i64,i64)>=sqlx::query_as("SELECT modified,size FROM music_tracks WHERE root_id=(SELECT id FROM active_root) AND path=?")
            .bind(logical).fetch_optional(self.pool()).await?;
        if old == Some(version) {
            return Ok(false);
        }
        let song = tokio::task::spawn_blocking(move || metadata::read(&resolved))
            .await
            .map_err(|_| error("无法读取音频标签"))?;
        let current = tokio::fs::metadata(path).await?;
        if (modified(&current), current.len() as i64) != version {
            return Ok(false);
        }
        self.save_music_batch(
            Some(folder),
            vec![Discovered {
                path: logical.to_owned(),
                modified: version.0,
                size: version.1,
                song,
            }],
        )
        .await?;
        Ok(true)
    }
}
