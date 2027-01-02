//! Shared read path for the per-device store and streaming book export.
//! Batches never span revisions. Exports only use permanent, verified rows.
use super::{Book, Chapter, Result};
use crate::{AppService, CoreError};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use sqlx::Row;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

const BATCH: i64 = 32;
const TARGET: usize = 768 * 1024;

#[derive(Clone, Copy, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BookWindow {
    pub start: i64,
    pub sections: i64,
    pub revision: i64,
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Purpose {
    Device,
    Txt,
    Epub,
}

fn changed() -> CoreError {
    CoreError::conflict("作品目录或保存权限已变化，请重新打开书籍")
}
impl Book {
    pub(super) fn window(&self, start: i64) -> BookWindow {
        BookWindow {
            start,
            sections: self.sections,
            revision: self.online.as_ref().map_or(0, |s| s.source_revision),
        }
    }
    pub(super) fn allow_output(&self, window: BookWindow, purpose: Purpose) -> Result<()> {
        if self.format == "pdf" || self.sections <= 0 {
            return Err(CoreError::bad_request("请使用原文件下载"));
        }
        if !(0..self.sections).contains(&window.start)
            || window.sections != self.sections
            || window.revision != self.window(0).revision
        {
            return Err(changed());
        }
        if let Some(site) = &self.online {
            let allowed = match purpose {
                Purpose::Device => site.device_copy,
                Purpose::Txt => site.export_txt,
                Purpose::Epub => site.export_epub,
            };
            if !allowed || !site.download_allowed || site.locked != 0 {
                return Err(CoreError::bad_request(
                    "该版本含受限章节，或书源未开放此保存方式",
                ));
            }
            if site.saved != self.sections && (purpose != Purpose::Device || !site.enabled) {
                return Err(CoreError::conflict(
                    "请先保存全部章节，临时缓存不计入完整下载",
                ));
            }
        }
        Ok(())
    }
}

impl AppService {
    pub async fn device_chapters(&self, id: &str, window: BookWindow) -> Result<Vec<Chapter>> {
        self.ensure_source_profiles().await?;
        self.output_batch(id, window, Purpose::Device).await
    }

    pub(super) async fn output_batch(
        &self,
        id: &str,
        window: BookWindow,
        purpose: Purpose,
    ) -> Result<Vec<Chapter>> {
        let info = self.book(id).await?;
        info.allow_output(window, purpose)?;
        let mut result = Vec::with_capacity(BATCH as usize);
        let mut bytes = 0;
        if info.online.is_none() {
            let rows:Vec<(String,i64,String,i64,i64)>=sqlx::query_as(
                "SELECT b.storage_key,c.ordinal,c.title,c.offset,c.length FROM books b JOIN book_sections c ON c.book_id=b.id
                 WHERE b.root_id=(SELECT id FROM active_root) AND b.id=? AND c.ordinal>=? ORDER BY c.ordinal LIMIT ?")
                .bind(id).bind(window.start).bind(BATCH).fetch_all(self.pool()).await?;
            let (key, _, _, offset, _) = rows.first().ok_or_else(changed)?;
            let mut file = tokio::fs::File::open(self.storage(key)?.join("text")).await?;
            file.seek(std::io::SeekFrom::Start(
                (*offset).try_into().map_err(|_| changed())?,
            ))
            .await?;
            let mut file = tokio::io::BufReader::with_capacity(64 * 1024, file);
            let mut at = *offset;
            for (_, section, title, off, len) in rows {
                if section != window.start + result.len() as i64
                    || at != off
                    || !(0..=super::text::BLOCK as i64).contains(&len)
                {
                    return Err(changed());
                }
                let mut buf = vec![0; len as usize];
                file.read_exact(&mut buf).await?;
                at += len;
                bytes += buf.len();
                let text = String::from_utf8(buf).map_err(|_| changed())?;
                result.push(Chapter {
                    section,
                    title,
                    text,
                });
                if bytes >= TARGET {
                    break;
                }
            }
            return Ok(result);
        }
        // Restrict the worst case to a handful of 512 KiB chapters. Never
        // await a website response with a cursor/SQLite connection held.
        let rows=sqlx::query("SELECT s.ordinal,s.title,c.body,c.saved,i.digest
             FROM book_sections s JOIN online_books o ON s.book_id=o.book_id
             JOIN book_sources src ON src.id=o.source_id
             LEFT JOIN book_chapter_cache c ON s.book_id=c.book_id AND s.ordinal=c.ordinal
             LEFT JOIN book_cache_integrity i ON i.book_id=c.book_id AND i.ordinal=c.ordinal
             WHERE o.root_id=(SELECT id FROM active_root) AND o.book_id=? AND s.ordinal>=?
             AND src.revision=? AND NOT EXISTS(SELECT 1 FROM book_locked_chapters WHERE book_id=o.book_id)
             ORDER BY s.ordinal LIMIT 8")
            .bind(id).bind(window.start).bind(window.revision).fetch_all(self.pool()).await?;
        if rows.is_empty() {
            return Err(changed());
        }
        for row in rows {
            let section: i64 = row.get("ordinal");
            if section != window.start + result.len() as i64 {
                return Err(changed());
            }
            let cached: Option<String> = row.get("body");
            if let Some(text) = cached {
                if purpose != Purpose::Device && row.get::<Option<bool>, _>("saved") != Some(true) {
                    return Err(changed());
                }
                if let Some(expected) = row.get::<Option<Vec<u8>>, _>("digest") {
                    if expected != Sha256::digest(text.as_bytes()).to_vec() {
                        return Err(CoreError::conflict("正文校验失败，请检查并重新下载"));
                    }
                } else {
                    meridian_book_source::check_text(&text).map_err(CoreError::bad_request)?;
                }
                bytes += text.len();
                result.push(Chapter {
                    section,
                    title: row.get("title"),
                    text,
                });
                if bytes >= TARGET {
                    break;
                }
            } else if purpose == Purpose::Device {
                if result.is_empty() {
                    let _slot = self
                        .inner
                        .book_sources
                        .device
                        .acquire()
                        .await
                        .map_err(|_| changed())?;
                    let item = self.book_chapter(id, section).await?;
                    self.book(id).await?.allow_output(window, purpose)?;
                    result.push(item);
                }
                break;
            } else {
                return Err(changed());
            }
        }
        Ok(result)
    }
}
