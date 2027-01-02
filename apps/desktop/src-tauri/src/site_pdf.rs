//! User-mediated, single-page print via the existing WebView2 profile.
//! No hidden navigation, script evaluation, plaintext extraction or shared storage.
use std::{
    io::{Read, Seek, SeekFrom},
    path::PathBuf,
    time::Duration,
};
use tauri::WebviewWindow;
use tempfile::TempPath;
use webview2_com::{Microsoft::Web::WebView2::Win32::ICoreWebView2_7, PrintToPdfCompletedHandler};
use windows_core::{Interface, HSTRING};

pub(super) struct Destination(PathBuf);
pub(super) struct Rendered {
    target: PathBuf,
    staging: TempPath,
}

fn filename(book: &str, chapter: &str) -> String {
    let clean = format!("{book} - {chapter}")
        .chars()
        .filter(|c| !c.is_control() && !r#"<>\|/:*?""#.contains(*c))
        .take(100)
        .collect::<String>();
    format!("{}.pdf", clean.trim_matches([' ', '.']))
}
pub(super) async fn prepare(
    window: &WebviewWindow,
    book: &str,
    title: &str,
) -> Result<Option<Destination>, String> {
    let file = rfd::AsyncFileDialog::new()
        .set_parent(window)
        .set_title("保存已打开的公开章节 · PDF")
        .set_file_name(filename(book, title))
        .add_filter("PDF 文档", &["pdf"])
        .save_file()
        .await;
    let Some(file) = file else {
        return Ok(None);
    };
    let path = file.path().to_owned();
    if !path.is_absolute()
        || !path
            .extension()
            .is_some_and(|v| v.eq_ignore_ascii_case("pdf"))
    {
        return Err("请选择 PDF 文件名".into());
    }
    if path.exists() {
        return Err("文件已存在，请另选文件名".into());
    }
    Ok(Some(Destination(path)))
}
impl Destination {
    pub(super) async fn render(self, view: &WebviewWindow) -> Result<Rendered, String> {
        let dir = self.0.parent().ok_or("目标目录不可用")?.to_path_buf();
        let temp = tokio::task::spawn_blocking(move || {
            tempfile::Builder::new()
                .prefix(".meridian-print-")
                .suffix(".pdf")
                .tempfile_in(dir)
        })
        .await
        .map_err(|_| "准备文件时中断")?
        .map_err(|_| "无法在目标目录创建文件")?
        .into_temp_path();
        let (tx, rx) = tokio::sync::oneshot::channel();
        view.with_webview(move |webview| {
            let path = HSTRING::from(temp.as_os_str());
            let done = PrintToPdfCompletedHandler::create(Box::new(move |status, ok| {
                let result = if status.is_ok() && ok {
                    Some(temp)
                } else {
                    None
                };
                let _ = tx.send(result);
                Ok(())
            }));
            // SAFETY: all COM calls run on WebView2's GUI thread, path is
            // alive through the call, and the callback owns the temporary file.
            unsafe {
                if let Ok(backend) = webview
                    .controller()
                    .CoreWebView2()
                    .and_then(|v| v.cast::<ICoreWebView2_7>())
                {
                    let _ = backend.PrintToPdf(&path, None, &done);
                }
            }
        })
        .map_err(|_| "无法访问打印窗口")?;
        let staging = tokio::time::timeout(Duration::from_secs(60), rx)
            .await
            .map_err(|_| "生成 PDF 超时")?
            .map_err(|_| "打印中断，请检查 WebView2 版本和页面状态")?
            .ok_or("网页未能打印，请确认页面已加载并允许保存")?;
        Ok(Rendered {
            target: self.0,
            staging,
        })
    }
}

fn validate_and_save(rendered: Rendered) -> Result<(), String> {
    let mut file = std::fs::File::open(&rendered.staging).map_err(|_| "无法读取打印结果")?;
    let length = file.metadata().map_err(|_| "无法检查文件")?.len();
    if !(256..=64 * 1024 * 1024).contains(&length) {
        return Err("PDF 为空或超出 64 MiB".into());
    }
    let mut head = [0; 5];
    let mut tail = [0; 128];
    if file.read_exact(&mut head).is_err()
        || &head != b"%PDF-"
        || file.seek(SeekFrom::End(-128)).is_err()
        || file.read_exact(&mut tail).is_err()
        || !tail.windows(5).any(|v| v == b"%%EOF")
    {
        return Err("打印返回了不完整的 PDF".into());
    }
    drop(file);
    rendered
        .staging
        .persist_noclobber(rendered.target)
        .map_err(|_| "保存失败，文件可能已存在")?;
    Ok(())
}
impl Rendered {
    pub(super) async fn save(self) -> Result<(), String> {
        tokio::task::spawn_blocking(move || validate_and_save(self))
            .await
            .map_err(|_| "写入 PDF 时中断")?
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    // Opt-in native integration test, no user data, network, page assets or login.
    #[test]
    #[ignore = "requires Windows WebView2 desktop session"]
    fn native_pdf_from_isolated_webview() {
        use tauri::{WebviewUrl, WebviewWindowBuilder};
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("阅读样本.pdf");
        let expected = target.clone();
        let data = root.path().join("browser");
        let mut context = crate::desktop_context();
        context.config_mut().app.windows.clear();
        context.config_mut().identifier = "com.meridian.qa.originpdf".into();
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let app = tauri::Builder::default()
            .any_thread()
            .setup(move |app| {
                let window = WebviewWindowBuilder::new(
                    app,
                    "qa-origin",
                    WebviewUrl::External("about:blank".parse().unwrap()),
                )
                .data_directory(data)
                .visible(false)
                .focused(false)
                .build()?;
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let result = tokio::time::timeout(Duration::from_secs(45), async {
                        const FIXTURE: &str = r#"
                        (() => {
                            document.title='Meridian QA';
                            document.body.innerHTML=
                              '<h1>第一章 · 初遇</h1><p>Meridian local test document</p>';
                            return document.body.childElementCount;
                        })()
                    "#;
                        if super::super::inspect_page(&window, FIXTURE).await? != "2" {
                            return Err("测试页面未就绪".into());
                        }
                        Destination(target).render(&window).await?.save().await
                    })
                    .await
                    .unwrap_or_else(|_| Err("原生打印超时".into()));
                    let _ = tx.send(result);
                    handle.exit(0);
                });
                Ok(())
            })
            .build(context)
            .unwrap();
        app.run_return(|_, _| {});
        rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
        let result = std::fs::read(expected).unwrap();
        assert!(result.len() > 1000 && result.starts_with(b"%PDF-"));
        eprintln!("WebView2 rendered {} bytes", result.len());
    }

    #[test]
    fn staging_checks_format_and_does_not_replace_files() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("out.pdf");
        let staged = |ok: bool| {
            let staging = tempfile::NamedTempFile::new_in(temp.path())
                .unwrap()
                .into_temp_path();
            let contents = if ok {
                format!("%PDF-1.4\n{}\n%%EOF\n", " ".repeat(320))
            } else {
                "bad".to_string()
            };
            std::fs::write(&staging, contents).unwrap();
            Rendered {
                target: path.clone(),
                staging,
            }
        };
        assert!(validate_and_save(staged(false)).is_err());
        assert!(!path.exists());
        validate_and_save(staged(true)).unwrap();
        assert!(validate_and_save(staged(true)).is_err());
        assert_eq!(filename("风/雨", "一:重逢"), "风雨 - 一重逢.pdf");
    }
}
