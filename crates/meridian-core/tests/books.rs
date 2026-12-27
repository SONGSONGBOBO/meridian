#![cfg(feature = "books")]

use meridian_core::{
    modules::books::{BookEdit, Bookmark, Position, ShelfQuery},
    AppService, CoreConfig, CoreError,
};
use std::io::{Cursor, Write};
use tempfile::TempDir;
use zip::{write::SimpleFileOptions, ZipWriter};

async fn setup(dir: &TempDir, root: &str) -> AppService {
    let mut config = CoreConfig::new(dir.path().join(root), dir.path().join("db"));
    config.discover_tools = false;
    AppService::new(config).await.unwrap()
}

fn package(files: &[(&str, &str)]) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, contents) in files {
        zip.start_file(*name, SimpleFileOptions::default()).unwrap();
        zip.write_all(contents.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

fn position() -> Position {
    Position {
        section: 1,
        sections: 2,
        fraction: 0.35,
    }
}

#[tokio::test]
async fn catalog_is_root_scoped_durable_and_deduplicated() {
    let dir = TempDir::new().unwrap();
    let service = setup(&dir, "a").await;
    let group = service.save_book_group(None, " 小说 ").await.unwrap();
    assert!(matches!(
        service.save_book_group(None, "小说").await,
        Err(CoreError::Conflict(_))
    ));
    let source = "第一章 春\r\n开篇\r\n第二章 夏\n正文".as_bytes();
    let (first, second) = tokio::join!(
        service.import_book("连载.TXT", Some(group), source),
        service.import_book("连载.TXT", Some(group), source)
    );
    let (first, second) = (first.unwrap(), second.unwrap());
    assert_eq!(first.id, second.id);
    assert_ne!(first.duplicate, second.duplicate);
    let id = &first.id;
    let file = service.book_original(id).await.unwrap().1;
    assert_eq!(std::fs::read(&file).unwrap(), source);
    assert_eq!(service.book_chapter(id, 1).await.unwrap().text, "正文\n");
    assert!(service.book_chapter(id, 2).await.is_err());
    assert!(service
        .save_position(
            id,
            Position {
                section: 2,
                ..position()
            }
        )
        .await
        .is_err());
    service.save_position(id, position()).await.unwrap();
    service
        .add_book_mark(
            id,
            Bookmark {
                position: position(),
                label: "第二章".into(),
            },
        )
        .await
        .unwrap();
    let b = setup(&dir, "b").await;
    assert!(b
        .shelf(ShelfQuery::default())
        .await
        .unwrap()
        .books
        .is_empty());
    assert!(b.book_original(id).await.is_err());
    assert!(b.book_chapter(id, 0).await.is_err());
    assert!(b.book_contents(id, 0, "").await.unwrap().is_empty());
    assert!(b.book_marks(id).await.unwrap().is_empty());
    assert!(b.save_position(id, position()).await.is_err());
    assert!(b.remove_book(id).await.is_err());
    assert!(b.delete_book_group(group).await.is_err());
    assert!(b
        .import_book("copy.txt", Some(group), source)
        .await
        .is_err());
    let reopened = setup(&dir, "a").await;
    let shelf = reopened
        .shelf(ShelfQuery {
            group_id: Some(group),
            q: "连载".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!((shelf.all, shelf.total, shelf.groups[0].count), (1, 1, 1));
    assert_eq!(shelf.books[0].fraction, 0.35);
    assert_eq!(reopened.book_marks(id).await.unwrap().len(), 1);
    let second = reopened
        .import_book("two.txt", None, "two".as_bytes())
        .await
        .unwrap();
    let batch = vec![id.clone(), second.id.clone()];
    assert!(reopened
        .move_books(&[id.clone(), "missing".into()], None)
        .await
        .is_err());
    assert_eq!(reopened.book(id).await.unwrap().group_id, Some(group));
    reopened.move_books(&batch, Some(group)).await.unwrap();
    assert_eq!(
        reopened.book(&second.id).await.unwrap().group_id,
        Some(group)
    );
    reopened.remove_book(&second.id).await.unwrap();
    reopened.delete_book_group(group).await.unwrap();
    assert!(reopened.book(id).await.unwrap().group_id.is_none());
    reopened
        .edit_book(
            id,
            BookEdit {
                group_id: None,
                title: "新书名".into(),
                author: "作者".into(),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        reopened
            .shelf(Default::default())
            .await
            .unwrap()
            .resume
            .unwrap()
            .title,
        "新书名"
    );
    reopened.remove_book(id).await.unwrap();
    assert!(!file.exists());
    for table in ["book_sections", "book_marks"] {
        let n: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}"))
            .fetch_one(service.pool())
            .await
            .unwrap();
        assert_eq!(n, 0);
    }
}

#[tokio::test]
async fn text_encodings_long_lines_and_bounded_toc() {
    let dir = TempDir::new().unwrap();
    let s = setup(&dir, "a").await;
    let legacy = "第一章 开始\n他推开了窗。";
    let (gbk, _, _) = encoding_rs::GBK.encode(legacy);
    let id = s
        .import_book("旧书.txt", None, gbk.as_ref())
        .await
        .unwrap()
        .id;
    let c = s.book_chapter(&id, 0).await.unwrap();
    assert_eq!(c.title, "第一章 开始");
    assert_eq!(c.text, "他推开了窗。\n");
    let utf16: Vec<_> = "\u{feff}# 标题\r新的一天"
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    let id = s
        .import_book("文档.md", None, utf16.as_slice())
        .await
        .unwrap()
        .id;
    assert_eq!(s.book_chapter(&id, 0).await.unwrap().title, "标题");
    let big = "长段落🙂".repeat(90_000);
    let id = s
        .import_book("长段落.txt", None, big.as_bytes())
        .await
        .unwrap()
        .id;
    let mut joined = String::new();
    for i in 0..s.book(&id).await.unwrap().sections {
        let chapter = s.book_chapter(&id, i).await.unwrap();
        assert!(chapter.text.len() <= 32768);
        joined.push_str(chapter.text.trim_end());
    }
    assert_eq!(joined, big);
    let short_lines = "x\n".repeat(10_000);
    let id = s
        .import_book("short.txt", None, short_lines.as_bytes())
        .await
        .unwrap()
        .id;
    assert!(s.book_chapter(&id, 0).await.unwrap().text.lines().count() <= 384);
    let body = (1..=1200)
        .map(|i| format!("Chapter {i}\ncontent\n"))
        .collect::<String>();
    let id = s
        .import_book("test.txt", None, body.as_bytes())
        .await
        .unwrap()
        .id;
    assert_eq!(s.book_contents(&id, 0, "").await.unwrap().len(), 101);
    assert_eq!(
        s.book_contents(&id, 100, "").await.unwrap()[0].title,
        "Chapter 101"
    );
    assert_eq!(
        s.book_contents(&id, 100, "1200").await.unwrap()[0].section,
        1199
    );
    assert_eq!(
        s.shelf(ShelfQuery {
            limit: Some(1),
            offset: 2,
            ..Default::default()
        })
        .await
        .unwrap()
        .books
        .len(),
        1
    );
}

#[tokio::test]
async fn reads_spine_in_order_and_docx_text_without_active_content() {
    let dir = TempDir::new().unwrap();
    let s = setup(&dir, "a").await;
    let epub = package(&[
        (
            "META-INF/container.xml",
            r#"<container><rootfile full-path="OPS/book.opf"/></container>"#,
        ),
        (
            "OPS/book.opf",
            r#"<package><metadata><dc:title>海 &amp; 山</dc:title><dc:creator>安</dc:creator></metadata><manifest><item id="b" href="part%202.xhtml"/><item id="a" href="a.xhtml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>"#,
        ),
        ("OPS/part 2.xhtml", "<body><h1>山</h1><p>夕阳</p></body>"),
        (
            "OPS/a.xhtml",
            "<body><h1>海</h1><script>unsafe</script><p>潮汐&#33;</p></body>",
        ),
    ]);
    let id = s
        .import_book("sample.epub", None, epub.as_slice())
        .await
        .unwrap()
        .id;
    let info = s.book(&id).await.unwrap();
    assert_eq!(info.title, "海 & 山");
    assert_eq!(info.author, "安");
    assert_eq!(s.book_chapter(&id, 0).await.unwrap().text, "潮汐!\n");
    assert_eq!(s.book_chapter(&id, 1).await.unwrap().title, "山");
    let word = package(&[(
        "word/document.xml",
        r#"<w:document><w:body><w:p><w:pStyle w:val="Heading1"/><w:r><w:t>开头</w:t></w:r></w:p><w:p><w:r><w:t>原</w:t><w:t>文</w:t></w:r></w:p></w:body></w:document>"#,
    )]);
    let id = s
        .import_book("sample.docx", None, word.as_slice())
        .await
        .unwrap()
        .id;
    let chapter = s.book_chapter(&id, 0).await.unwrap();
    assert_eq!(chapter.title, "开头");
    assert_eq!(chapter.text, "原文\n");
    for name in [
        "fake.pdf",
        "fake.docx",
        "fake.epub",
        "fake.exe",
        "../fake.txt",
    ] {
        assert!(s.import_book(name, None, "bad".as_bytes()).await.is_err());
    }
    assert_eq!(s.shelf(Default::default()).await.unwrap().all, 2);
}
