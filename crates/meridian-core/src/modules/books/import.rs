use super::{archive, check_group, clean, text, Imported, Result, MAX_BOOK_BYTES};
use crate::{models::now_ms, AppService, CoreError};
use sha2::{Digest, Sha256};
use sqlx::QueryBuilder;
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};
use tempfile::TempDir;
use tokio::{
    fs,
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
};

struct Staged {
    dir: TempDir,
    name: String,
    format: String,
    size: u64,
    digest: String,
    group: Option<i64>,
}

struct Parsed {
    title: String,
    author: String,
    encoding: Option<String>,
    sections: Vec<text::Section>,
}

impl Staged {
    fn parse(&self) -> Result<Parsed> {
        let mut file = File::open(self.dir.path().join("original"))?;
        let path = self.dir.path().join("text");
        let mut parsed = Parsed {
            title: Path::new(&self.name)
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .trim()
                .chars()
                .take(200)
                .collect(),
            author: String::new(),
            encoding: None,
            sections: vec![],
        };
        match self.format.as_str() {
            "pdf" => {
                let mut head = [0; 5];
                let mut tail = vec![];
                file.seek(SeekFrom::Start(self.size.saturating_sub(4096)))?;
                file.read_to_end(&mut tail)?;
                file.rewind()?;
                if file.read(&mut head)? != 5
                    || &head != b"%PDF-"
                    || !tail.windows(5).any(|w| w == b"%%EOF")
                {
                    return Err(CoreError::bad_request("无效或不完整的 PDF"));
                }
            }
            "epub" | "docx" => {
                let mut writer = text::Writer::new(&path)?;
                let (title, author) = archive::read(file, self.format == "docx", &mut writer)?;
                if !title.is_empty() {
                    parsed.title = title.split_whitespace().collect::<Vec<_>>().join(" ");
                }
                parsed.author = author.split_whitespace().collect::<Vec<_>>().join(" ");
                parsed.sections = writer.finish()?;
            }
            _ => {
                let (sections, encoding) = text::plain(file, &path)?;
                parsed.sections = sections;
                parsed.encoding = Some(encoding);
            }
        }
        Ok(parsed)
    }
}

fn task_error(error: tokio::task::JoinError) -> CoreError {
    tracing::error!(%error, "书架导入任务中断");
    CoreError::conflict("导入中断，请重试")
}

impl AppService {
    async fn stage_book(
        &self,
        name: &str,
        group: Option<i64>,
        mut reader: impl AsyncRead + Unpin,
    ) -> Result<(tokio::sync::OwnedSemaphorePermit, Staged)> {
        let name = clean(name, 255)?;
        if name.contains(['/', '\\']) {
            return Err(CoreError::bad_request("文件名不能包含路径"));
        }
        let format = name
            .rsplit_once('.')
            .filter(|(stem, _)| !stem.trim().is_empty())
            .map(|(_, ext)| ext.to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(
            format.as_str(),
            "txt" | "md" | "markdown" | "epub" | "docx" | "pdf"
        ) {
            return Err(CoreError::bad_request(
                "支持 TXT、Markdown、EPUB、DOCX 和 PDF",
            ));
        }
        let permit = self
            .inner
            .book_imports
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| CoreError::conflict("服务正在关闭"))?;
        let base = self.inner.config.data_dir.join("books");
        fs::create_dir_all(&base).await?;
        let dir = tempfile::Builder::new()
            .prefix("book-")
            .rand_bytes(24)
            .tempdir_in(base)?;
        let mut dest = fs::File::create(dir.path().join("original")).await?;
        let mut buf = vec![0; 128 * 1024];
        let mut size = 0;
        let mut hash = Sha256::new();
        loop {
            let n = reader.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            size += n as u64;
            if size > MAX_BOOK_BYTES {
                return Err(CoreError::bad_request("单个文件不能超过 128 MiB"));
            }
            hash.update(&buf[..n]);
            dest.write_all(&buf[..n]).await?;
        }
        dest.flush().await?;
        drop(dest);
        if size == 0 {
            return Err(CoreError::bad_request("无法导入空文件"));
        }
        let digest = hex::encode(hash.finalize());
        let staged = Staged {
            dir,
            name: name.into(),
            format,
            size,
            digest,
            group,
        };
        Ok((permit, staged))
    }

    /// Host-only parsing for a user-selected local copy. It never commits an
    /// upload to the shared book catalog, even on deduplication or disconnect.
    pub async fn temporary_reading_copy(
        &self,
        format: &str,
        reader: impl AsyncRead + Unpin,
    ) -> Result<TemporaryBook> {
        if !matches!(format, "txt" | "md" | "markdown" | "epub" | "docx") {
            return Err(CoreError::bad_request(
                "请使用 TXT、EPUB、Markdown 或 DOCX 文件",
            ));
        }
        let (permit, staged) = self
            .stage_book(&format!("book.{format}"), None, reader)
            .await?;
        let (staged, parsed, permit) = tokio::task::spawn_blocking(move || {
            let parsed = staged.parse()?;
            Ok::<_, CoreError>((staged, parsed, permit))
        })
        .await
        .map_err(task_error)??;
        let file = fs::File::open(staged.dir.path().join("text")).await?;
        Ok(TemporaryBook {
            file: tokio::io::BufReader::with_capacity(65536, file),
            _staged: staged,
            _permit: permit,
            parsed,
            next: 0,
        })
    }

    pub async fn import_book(
        &self,
        name: &str,
        group: Option<i64>,
        reader: impl AsyncRead + Unpin,
    ) -> Result<Imported> {
        let (permit, staged) = self.stage_book(name, group, reader).await?;
        let service = self.clone();
        // Once staged, let commit and ownership transfer finish together even
        // if the HTTP client drops its response while SQLite is committing.
        tokio::spawn(async move {
            let _permit = permit;
            if let Some(id) = sqlx::query_scalar(
                "SELECT id FROM books WHERE root_id=(SELECT id FROM active_root) AND digest=?",
            )
            .bind(&staged.digest)
            .fetch_optional(service.pool())
            .await?
            {
                return Ok(Imported {
                    id,
                    duplicate: true,
                });
            }
            let (staged, parsed) = tokio::task::spawn_blocking(move || {
                let data = staged.parse()?;
                Ok::<_, CoreError>((staged, data))
            })
            .await
            .map_err(task_error)??;
            service.commit_book(staged, parsed).await
        })
        .await
        .map_err(task_error)?
    }

    async fn commit_book(&self, staged: Staged, parsed: Parsed) -> Result<Imported> {
        let mut tx = self.pool().begin_with("BEGIN IMMEDIATE").await?;
        check_group(&mut tx, staged.group).await?;
        let id = uuid::Uuid::new_v4().to_string();
        let key = staged.dir.path().file_name().unwrap().to_string_lossy();
        let inserted = sqlx::query("INSERT INTO books(id,root_id,group_id,digest,storage_key,original_name,title,author,format,size,encoding,sections,added_at)
            VALUES(?,(SELECT id FROM active_root),?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(root_id,digest) DO NOTHING")
            .bind(&id).bind(staged.group).bind(&staged.digest).bind(key.as_ref())
            .bind(staged.name).bind(parsed.title).bind(parsed.author).bind(staged.format)
            .bind(staged.size as i64).bind(parsed.encoding).bind(parsed.sections.len() as i64)
            .bind(now_ms()).execute(&mut *tx).await?;
        if inserted.rows_affected() == 0 {
            let id = sqlx::query_scalar(
                "SELECT id FROM books WHERE root_id=(SELECT id FROM active_root) AND digest=?",
            )
            .bind(staged.digest)
            .fetch_one(&mut *tx)
            .await?;
            return Ok(Imported {
                id,
                duplicate: true,
            });
        }
        for (page, batch) in parsed.sections.chunks(180).enumerate() {
            QueryBuilder::new("INSERT INTO book_sections(book_id,ordinal,title,offset,length) ")
                .push_values(batch.iter().enumerate(), |mut row, (i, s)| {
                    row.push_bind(&id)
                        .push_bind((page * 180 + i) as i64)
                        .push_bind(&s.title)
                        .push_bind(s.offset as i64)
                        .push_bind(s.length as i64);
                })
                .build()
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        let _ = staged.dir.keep();
        self.publish("books");
        Ok(Imported {
            id,
            duplicate: false,
        })
    }
}

pub struct TemporaryBook {
    file: tokio::io::BufReader<fs::File>,
    _staged: Staged,
    _permit: tokio::sync::OwnedSemaphorePermit,
    parsed: Parsed,
    next: usize,
}

impl TemporaryBook {
    pub fn header(&self) -> serde_json::Value {
        serde_json::json!({"sections":self.parsed.sections.len(),"title":self.parsed.title,"author":self.parsed.author})
    }
    pub async fn next_batch(&mut self) -> Result<Vec<super::Chapter>> {
        let mut batch = Vec::with_capacity(24);
        for entry in self.parsed.sections.iter().skip(self.next).take(24) {
            let mut bytes = vec![0u8; entry.length];
            self.file.read_exact(&mut bytes).await?;
            let text =
                String::from_utf8(bytes).map_err(|_| CoreError::conflict("无法读取临时章节"))?;
            batch.push(super::Chapter {
                section: self.next as i64,
                title: entry.title.clone(),
                text,
            });
            self.next += 1;
        }
        Ok(batch)
    }
}
