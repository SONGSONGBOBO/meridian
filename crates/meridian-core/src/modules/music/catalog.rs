use super::*;
use sqlx::{QueryBuilder, Sqlite};

impl AppService {
    fn compact_music_folders(&self, rows: Vec<SqliteRow>) -> Vec<Folder> {
        let ctx = self.access_context(AccessScope::Remote);
        rows.into_iter()
            .map(|row| {
                let path: String = row.get("path");
                Folder {
                    id: row.get("id"),
                    available: applies(&ctx, &path, row.get("binding")),
                    path,
                    count: row.get("n"),
                    scanned: row.get("scanned"),
                }
            })
            .collect()
    }

    pub async fn music_collection(&self, admin: bool) -> Result<Collection> {
        let rows = sqlx::query(
            "SELECT f.*, (SELECT count(*) FROM music_tracks t WHERE t.folder=f.id) n
            FROM music_folders f WHERE root_id=(SELECT id FROM active_root) ORDER BY path",
        )
        .fetch_all(self.pool())
        .await?;
        let mut folders = self.compact_music_folders(rows);
        if !admin {
            folders.retain(|f| f.available);
        }
        let extra:i64=sqlx::query_scalar("SELECT count(*) FROM music_tracks WHERE root_id=(SELECT id FROM active_root) AND folder IS NULL")
            .fetch_one(self.pool()).await?;
        Ok(Collection {
            key: binding(self.root()),
            count: extra
                + folders
                    .iter()
                    .filter(|v| v.available)
                    .map(|v| v.count)
                    .sum::<i64>(),
            folders,
        })
    }

    pub async fn music_page(&self, q: Browse) -> Result<Page> {
        if q.q.len() > 512 || !matches!(q.group.as_str(), "" | "albums" | "artists") {
            return Err(error("查询参数不正确"));
        }
        let ctx = self.access_context(AccessScope::Remote);
        let allowed = sqlx::query(
            "SELECT id,path,binding FROM music_folders WHERE root_id=(SELECT id FROM active_root)",
        )
        .fetch_all(self.pool())
        .await?;
        let word = normalized(&q.q);
        let chars = word.chars().collect::<Vec<_>>();
        let group = !q.group.is_empty();
        let mut sql = QueryBuilder::<Sqlite>::new(if group {
            "SELECT hit.*, g.n FROM (SELECT t.id, count(*) AS n, max(t.modified) AS newest"
        } else {
            "SELECT t.*"
        });
        match chars.as_slice() {
            [] => {
                sql.push(" FROM music_tracks t");
                if group && q.artist.is_none() && q.album.is_none() && q.album_artist.is_none() {
                    sql.push(if q.group == "albums" {
                        " INDEXED BY music_album_rollup"
                    } else {
                        " INDEXED BY music_artist_rollup"
                    });
                }
                sql.push(" WHERE 1=1");
            }
            [one] => {
                // Each character is the first half of at least one pair, including
                // the final character (paired with NUL). Match only the pair at
                // the first occurrence so repeated letters cannot duplicate rows.
                let start = pair(*one, '\0');
                sql.push(" FROM music_terms p CROSS JOIN music_tracks t ON t.id=p.track WHERE p.pair BETWEEN ")
                   .push_bind(start).push(" AND ").push_bind(start+0x10ffff)
                   .push(" AND p.pair=").push_bind(start)
                   .push("+coalesce(unicode(substr(t.search,instr(t.search,").push_bind(&word).push(")+1,1)),0)");
            }
            _ => {
                // Starting at the suffix avoids walking an entire common artist
                // prefix. Intersect up to two more pairs in the index before
                // touching the wide track row; instr below is the final check.
                let len = chars.len();
                let last = pair(chars[len - 2], chars[len - 1]);
                let first = pair(chars[0], chars[1]);
                let middle = pair(chars[len / 2 - 1], chars[len / 2]);
                sql.push(" FROM music_terms p");
                if first != last {
                    sql.push(" CROSS JOIN music_terms a ON a.track=p.track AND a.pair=")
                        .push_bind(first);
                }
                if middle != last && middle != first {
                    sql.push(" CROSS JOIN music_terms b ON b.track=p.track AND b.pair=")
                        .push_bind(middle);
                }
                sql.push(" CROSS JOIN music_tracks t ON t.id=p.track WHERE p.pair=")
                    .push_bind(last);
            }
        }
        sql.push(" AND t.root_id=(SELECT id FROM active_root) AND (t.folder IS NULL");
        for row in allowed {
            if applies(&ctx, row.get("path"), row.get("binding")) {
                sql.push(" OR t.folder=")
                    .push_bind(row.get::<String, _>("id"));
            }
        }
        sql.push(")");
        if !word.is_empty() {
            sql.push(" AND instr(t.search,")
                .push_bind(&word)
                .push(")>0");
        }
        let by_album = q.album.is_some();
        for (field, value) in [
            ("folder", q.folder),
            ("artist", q.artist),
            ("album", q.album),
            ("album_artist", q.album_artist),
        ] {
            if let Some(value) = value {
                if value.len() > 1024 {
                    return Err(error("筛选词过长"));
                }
                sql.push(" AND t.").push(field).push("=").push_bind(value);
            }
        }
        match q.group.as_str() {
            "albums" => sql.push(
                " GROUP BY t.album,t.album_artist ORDER BY newest DESC,t.album,t.album_artist",
            ),
            "artists" => sql.push(" GROUP BY t.artist ORDER BY t.artist COLLATE NOCASE"),
            _ if by_album => sql.push(" ORDER BY t.disc,t.number,t.path"),
            _ if chars.len() == 1 => sql.push(" ORDER BY p.pair,p.track"),
            _ if !chars.is_empty() => sql.push(" ORDER BY p.track DESC"),
            _ => sql.push(" ORDER BY t.modified DESC,t.id"),
        };
        let limit = q.limit.unwrap_or(48).clamp(1, 100) as usize;
        sql.push(" LIMIT ")
            .push_bind((limit + 1) as i64)
            .push(" OFFSET ")
            .push_bind(q.offset);
        if group {
            sql.push(") g JOIN music_tracks hit ON hit.id=g.id");
            if q.group == "albums" {
                sql.push(" ORDER BY g.newest DESC,hit.album,hit.album_artist");
            } else {
                sql.push(" ORDER BY hit.artist COLLATE NOCASE,hit.artist");
            }
        }
        let mut rows = sql.build().fetch_all(self.pool()).await?;
        let more = rows.len() > limit;
        rows.truncate(limit);
        Ok(Page {
            items: rows.into_iter().map(Track::from_row).collect(),
            more,
            channels: Vec::new(),
        })
    }

    pub async fn music_add_folder(&self, path: String) -> Result<String> {
        let ctx = self.access_context(AccessScope::Remote);
        let root = tokio::task::spawn_blocking(move || access::resolve_dir_path(&ctx, &path))
            .await
            .map_err(|_| error("读取目录失败"))??;
        let Some(canonical) = root.canonical else {
            return Err(error("请选择真实目录"));
        };
        if canonical.parent().is_none() {
            return Err(error("请选择磁盘内的音乐文件夹"));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        let folders: Vec<String> = sqlx::query_scalar(
            "SELECT path FROM music_folders WHERE root_id=(SELECT id FROM active_root)",
        )
        .fetch_all(&mut *tx)
        .await?;
        if folders.len() >= 24 {
            return Err(error("音乐目录已达 24 个"));
        }
        if folders.iter().any(|p| {
            let included = |a: &str, b: &str| {
                a == b
                    || (a.is_empty() && !b.starts_with("@root/"))
                    || b.strip_prefix(a).is_some_and(|s| s.starts_with('/'))
            };
            included(p, &root.logical) || included(&root.logical, p)
        }) {
            return Err(CoreError::conflict("目录与已有音乐目录重叠"));
        }
        sqlx::query("INSERT INTO music_folders(id,root_id,path,binding) VALUES(?,(SELECT id FROM active_root),?,?)")
            .bind(&id).bind(&root.logical).bind(binding(&root.space_root)).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(id)
    }

    pub async fn music_remove_folder(&self, id: &str) -> Result<()> {
        let n = sqlx::query(
            "DELETE FROM music_folders WHERE root_id=(SELECT id FROM active_root) AND id=?",
        )
        .bind(id)
        .execute(self.pool())
        .await?;
        if n.rows_affected() == 0 {
            return Err(missing());
        }
        self.publish("music");
        Ok(())
    }

    pub async fn music_file(&self, id: i64, version: Option<&str>) -> Result<(Track, PathBuf)> {
        let row=sqlx::query("SELECT t.*,f.binding AS identity FROM music_tracks t LEFT JOIN music_folders f ON f.id=t.folder
            WHERE t.root_id=(SELECT id FROM active_root) AND t.id=?")
            .bind(id).fetch_optional(self.pool()).await?.ok_or_else(missing)?;
        if let Some(identity) = row.get::<Option<String>, _>("identity") {
            if !applies(
                &self.access_context(AccessScope::Remote),
                row.get("path"),
                &identity,
            ) {
                return Err(missing());
            }
        }
        let track = Track::from_row(row);
        let (_, file) = self
            .resolve_file_for_read(track.path.as_deref().ok_or_else(missing)?)
            .await?;
        let meta = tokio::fs::metadata(&file).await?;
        let actual = format!("{}-{}", scan::modified(&meta), meta.len());
        if track.version != actual || version.is_some_and(|v| v != actual) {
            return Err(CoreError::conflict("音频文件已改变，请更新曲库后重试"));
        }
        Ok((track, file))
    }
    pub async fn music_art(&self, file: PathBuf, size: u32) -> Result<Vec<u8>> {
        tokio::task::spawn_blocking(move || metadata::cover(&file, size))
            .await
            .map_err(|_| error("读取封面失败"))?
            .ok_or_else(missing)
    }
    pub async fn music_lyrics(&self, file: PathBuf) -> Result<Option<String>> {
        tokio::task::spawn_blocking(move || metadata::lyrics(&file))
            .await
            .map_err(|_| error("读取歌词失败"))
    }
}
