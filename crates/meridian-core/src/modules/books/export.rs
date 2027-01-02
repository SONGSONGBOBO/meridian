//! Bounded, back-pressured TXT/EPUB output. The caller receives the file
//! only after all rows were read, validated and the archive closed.
use super::{output::Purpose, Book, Chapter, Result};
use crate::{AppService, CoreError};
use std::{
    fs::File,
    io::{BufWriter, Seek, Write},
};
use tokio::sync::mpsc;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

pub struct BookExport {
    pub name: String,
    pub content_type: &'static str,
    pub file: tokio::fs::File,
    pub length: u64,
}
const MAX_EXPORT: u64 = 1024 * 1024 * 1024;
fn xml(v: &str) -> String {
    v.chars()
        .filter(|&c| {
            (!c.is_control() || matches!(c, '\n' | '\t')) && !matches!(c, '\u{fffe}' | '\u{ffff}')
        })
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
fn zip_error(e: zip::result::ZipError) -> CoreError {
    CoreError::conflict(format!("EPUB 生成失败，{e}"))
}
fn entry(zip: &mut ZipWriter<BufWriter<File>>, name: &str, body: &str) -> Result<()> {
    let method = if name == "mimetype" {
        CompressionMethod::Stored
    } else {
        CompressionMethod::Deflated
    };
    zip.start_file(
        name,
        SimpleFileOptions::default().compression_method(method),
    )
    .map_err(zip_error)?;
    zip.write_all(body.as_bytes())?;
    Ok(())
}
fn xhtml(title: &str, body: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh"><head><title>{title}</title><meta charset="utf-8" /></head><body>{body}</body></html>"#
    )
}
fn create_file(
    book: Book,
    format: Purpose,
    mut input: mpsc::Receiver<Vec<Chapter>>,
) -> Result<File> {
    let mut file = Some(BufWriter::new(tempfile::tempfile()?));
    let mut epub = None;
    if format == Purpose::Epub {
        let mut zip = ZipWriter::new(
            file.take()
                .ok_or_else(|| CoreError::conflict("未创建临时文件"))?,
        );
        entry(&mut zip, "mimetype", "application/epub+zip")?;
        epub = Some(zip);
    }
    let mut count = 0;
    let mut size = 0u64;
    let mut toc = String::new();
    let mut manifest = String::new();
    let mut spine = String::new();
    // Keep the archive and OPF spine compact even at the 50k section limit.
    // Individual chapters always retain their own navigation fragment.
    let per_file = (book.sections as usize).div_ceil(4096).max(1);
    let mut part = 1usize;
    let mut in_part = 0usize;
    let mut body = String::new();
    let mut first_title = String::new();
    while let Some(page) = input.blocking_recv() {
        for ch in page {
            if ch.section != count {
                return Err(CoreError::conflict("章节顺序有变动"));
            }
            count += 1;
            size += ch.text.len() as u64 + ch.title.len() as u64;
            if size > MAX_EXPORT {
                return Err(CoreError::bad_request("导出正文超过 1 GiB，请分卷保存"));
            }
            if let Some(zip) = epub.as_mut() {
                let t = xml(&ch.title);
                if in_part == 0 {
                    first_title.clone_from(&t);
                }
                in_part += 1;
                let name = format!("part{part}.xhtml");
                body.push_str(&format!(
                    r#"<section id="chapter{count}" epub:type="chapter"><h1>{t}</h1>"#
                ));
                for line in ch.text.lines() {
                    body.push_str("<p>");
                    body.push_str(&xml(line));
                    body.push_str("</p>");
                }
                body.push_str("</section>");
                toc.push_str(&format!(
                    r#"<li><a href="{name}#chapter{count}">{t}</a></li>"#
                ));
                if in_part == per_file || count == book.sections || body.len() >= 1024 * 1024 {
                    entry(zip, &format!("EPUB/{name}"), &xhtml(&first_title, &body))?;
                    manifest.push_str(&format!(
                        r#"<item id="p{part}" href="{name}" media-type="application/xhtml+xml"/>"#
                    ));
                    spine.push_str(&format!(r#"<itemref idref="p{part}"/>"#));
                    part += 1;
                    in_part = 0;
                    body.clear();
                }
            } else {
                writeln!(
                    file.as_mut()
                        .ok_or_else(|| CoreError::conflict("写入中断"))?,
                    "{}\n\n{}\n",
                    ch.title,
                    ch.text
                )?;
            }
        }
    }
    if count != book.sections {
        return Err(CoreError::conflict("导出中断，未写入完整书籍"));
    }
    if let Some(mut zip) = epub {
        entry(
            &mut zip,
            "META-INF/container.xml",
            r#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
        )?;
        entry(
            &mut zip,
            "EPUB/nav.xhtml",
            &xhtml(
                "目录",
                &format!(r#"<nav epub:type="toc" id="toc"><h1>目录</h1><ol>{toc}</ol></nav>"#),
            ),
        )?;
        let title = xml(&book.title);
        let author = xml(&book.author);
        let id = xml(&book.id);
        let modified = chrono::Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
        entry(
            &mut zip,
            "EPUB/package.opf",
            &format!(
                r#"<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="pub-id">urn:uuid:{id}</dc:identifier><dc:title>{title}</dc:title><dc:language>zh</dc:language><dc:creator>{author}</dc:creator><meta property="dcterms:modified">{modified}</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>{manifest}</manifest><spine>{spine}</spine></package>"#
            ),
        )?;
        file = Some(zip.finish().map_err(zip_error)?);
    }
    let mut file = file.ok_or_else(|| CoreError::conflict("导出中断"))?;
    file.flush()?;
    let mut output = file
        .into_inner()
        .map_err(|e| CoreError::Io(e.into_error()))?;
    output.rewind()?;
    Ok(output)
}
impl AppService {
    pub async fn export_book_file(&self, id: &str, kind: &str) -> Result<BookExport> {
        let (purpose, content_type) = match kind {
            "txt" => (Purpose::Txt, "text/plain; charset=utf-8"),
            "epub" => (Purpose::Epub, "application/epub+zip"),
            _ => return Err(CoreError::bad_request("不支持的导出格式")),
        };
        self.ensure_source_profiles().await?;
        let book = self.book(id).await?;
        let mut window = book.window(0);
        book.allow_output(window, purpose)?;
        let title = book
            .title
            .chars()
            .filter(|c| !c.is_control() && !r#"\/:*?"<>|"#.contains(*c))
            .take(100)
            .collect::<String>();
        let name = format!("{}.{}", title.trim_matches([' ', '.']), kind);
        let _slot = self
            .inner
            .book_sources
            .export
            .acquire()
            .await
            .map_err(|_| CoreError::conflict("服务已关闭"))?;
        let (tx, rx) = mpsc::channel(2);
        let writer = tokio::task::spawn_blocking(move || create_file(book, purpose, rx));
        while window.start < window.sections {
            let items = self.output_batch(id, window, purpose).await?;
            if items.is_empty() {
                return Err(CoreError::conflict("书籍不完整"));
            }
            window.start += items.len() as i64;
            if tx.send(items).await.is_err() {
                break;
            }
        }
        drop(tx);
        let file = writer
            .await
            .map_err(|_| CoreError::conflict("书籍导出中断"))??;
        self.book(id)
            .await?
            .allow_output(super::BookWindow { start: 0, ..window }, purpose)?;
        let length = file.metadata()?.len();
        Ok(BookExport {
            name,
            content_type,
            length,
            file: tokio::fs::File::from_std(file),
        })
    }
}
