//! Stream a device-only EPUB from the trusted main webview into a user-picked
//! destination. Neither the public site nor a LAN client receives a path or
//! a filesystem handle. An interrupted export only drops a temporary file.
use super::require_main;
use std::{
    io::{Read, Seek, SeekFrom, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tauri::{
    ipc::{InvokeBody, Request},
    State, WebviewWindow,
};
use tempfile::NamedTempFile;
use uuid::Uuid;

const MAX_CHUNK: usize = 512 * 1024;
const MAX_FILE: u64 = u32::MAX as u64;
const COMMENT: &[u8] = b"Meridian-Edition-1";
#[derive(Clone, Default)]
pub(crate) struct Exports(Arc<Mutex<Option<Export>>>);

struct Export {
    id: Uuid,
    target: PathBuf,
    stage: NamedTempFile,
    bytes: u64,
}

impl Export {
    fn new(target: PathBuf) -> Result<Self, String> {
        if !target.is_absolute()
            || !target
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("epub"))
        {
            return Err("请选择 EPUB 文件名".into());
        }
        if target.exists() {
            return Err("该文件已存在，请使用其他文件名".into());
        }
        let dir = target.parent().ok_or("导出目录无效")?;
        let stage = tempfile::Builder::new()
            .prefix(".meridian-epub-")
            .suffix(".part")
            .tempfile_in(dir)
            .map_err(|_| "无法在目标目录中创建临时文件")?;
        Ok(Self {
            id: Uuid::new_v4(),
            target,
            stage,
            bytes: 0,
        })
    }
    fn append(&mut self, offset: u64, chunk: &[u8]) -> Result<u64, String> {
        if self.bytes != offset
            || chunk.is_empty()
            || chunk.len() > MAX_CHUNK
            || self.bytes + chunk.len() as u64 > MAX_FILE
        {
            return Err("EPUB 分块顺序或大小有误".into());
        }
        self.stage
            .write_all(chunk)
            .map_err(|_| "EPUB 写入失败，请检查可用空间")?;
        self.bytes += chunk.len() as u64;
        Ok(self.bytes)
    }
    fn complete(mut self, expected: u64) -> Result<(), String> {
        // The writer emits a STORE-only EPUB with the first uncompressed
        // mimetype entry and a fixed EOCD comment. Reject partial transfers
        // (including the case where the last IPC call was interrupted).
        if expected != self.bytes || expected < 128 || !self.check_structure().unwrap_or(false) {
            return Err("EPUB 文件未完整写入".into());
        }
        self.stage
            .as_file()
            .sync_all()
            .map_err(|_| "无法完成 EPUB 写入")?;
        self.stage
            .persist_noclobber(&self.target)
            .map_err(|_| "无法保存 EPUB，请检查目录或换用其他文件名")?;
        Ok(())
    }
    fn check_structure(&mut self) -> std::io::Result<bool> {
        let mut first = [0u8; 58];
        let mut last = [0u8; 22 + COMMENT.len()];
        let file = self.stage.as_file_mut();
        if file.metadata()?.len() != self.bytes {
            return Ok(false);
        }
        file.rewind()?;
        file.read_exact(&mut first)?;
        file.seek(SeekFrom::End(-(last.len() as i64)))?;
        file.read_exact(&mut last)?;
        let size = u32::from_le_bytes([last[12], last[13], last[14], last[15]]) as u64;
        let position = u32::from_le_bytes([last[16], last[17], last[18], last[19]]) as u64;
        Ok(&first[..4] == b"PK\x03\x04"
            && first[6..10] == [0; 4]
            && first[26..30] == [8, 0, 0, 0]
            && &first[30..] == b"mimetypeapplication/epub+zip"
            && &last[..4] == b"PK\x05\x06"
            && last[4..8] == [0; 4]
            && last[8..10] == last[10..12]
            && u16::from_le_bytes([last[10], last[11]]) >= 6
            && position >= 58
            && size >= 6 * 46
            && position + size + last.len() as u64 == self.bytes
            && last[20..22] == (COMMENT.len() as u16).to_le_bytes()
            && &last[22..] == COMMENT)
    }
}
impl Exports {
    pub(crate) fn clear(&self) {
        if let Ok(mut slot) = self.0.lock() {
            slot.take();
        }
    }
    fn begin(&self, target: PathBuf) -> Result<Uuid, String> {
        let mut slot = self.0.lock().map_err(|_| "无法开始 EPUB 导出")?;
        if slot.is_some() {
            return Err("正在导出另一本书，请稍候".into());
        }
        let export = Export::new(target)?;
        let id = export.id;
        *slot = Some(export);
        Ok(id)
    }
    fn write(&self, id: Uuid, offset: u64, bytes: &[u8]) -> Result<u64, String> {
        let mut slot = self.0.lock().map_err(|_| "EPUB 写入异常")?;
        let current = slot
            .as_mut()
            .filter(|x| x.id == id)
            .ok_or("导出任务不存在")?;
        let written = current.append(offset, bytes);
        if written.is_err() {
            slot.take();
        }
        written
    }
    fn finish(&self, id: Uuid, expected: Option<u64>) -> Result<(), String> {
        let export = self
            .0
            .lock()
            .map_err(|_| "EPUB 导出异常")?
            .take_if(|x| x.id == id)
            .ok_or("导出任务已结束")?;
        if let Some(len) = expected {
            export.complete(len)
        } else {
            Ok(())
        }
    }
}

fn name_for(title: &str) -> String {
    let clean: String = title
        .chars()
        .filter(|c| !c.is_control() && !r#"<>\|/:*?""#.contains(*c))
        .take(100)
        .collect();
    let base = clean.trim_matches([' ', '.']);
    format!(
        "{}.epub",
        if base.is_empty() {
            "书架副本"
        } else {
            base
        }
    )
}
#[tauri::command]
pub(crate) async fn begin_book_epub(
    window: WebviewWindow,
    storage: State<'_, Exports>,
    title: String,
) -> Result<Option<Uuid>, String> {
    require_main(&window)?;
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("导出本机书架 EPUB")
        .set_file_name(name_for(&title))
        .add_filter("EPUB 电子书", &["epub"])
        .save_file()
        .await
    else {
        return Ok(None);
    };
    require_main(&window)?;
    let exports = storage.inner().clone();
    let path = file.path().to_owned();
    tokio::task::spawn_blocking(move || exports.begin(path))
        .await
        .map_err(|_| "创建导出任务时中断")?
        .map(Some)
}
#[tauri::command]
pub(crate) async fn write_book_epub(
    window: WebviewWindow,
    storage: State<'_, Exports>,
    request: Request<'_>,
) -> Result<u64, String> {
    require_main(&window)?;
    let header = |name: &str| request.headers().get(name).and_then(|h| h.to_str().ok());
    let id = header("x-meridian-export")
        .and_then(|v| Uuid::parse_str(v).ok())
        .ok_or("缺少导出标识")?;
    let offset = header("x-meridian-offset")
        .and_then(|v| v.parse::<u64>().ok())
        .ok_or("缺少分块偏移")?;
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) if !bytes.is_empty() && bytes.len() <= MAX_CHUNK => bytes.clone(),
        _ => return Err("EPUB 分块无效".into()),
    };
    let exports = storage.inner().clone();
    tokio::task::spawn_blocking(move || exports.write(id, offset, &bytes))
        .await
        .map_err(|_| "写入 EPUB 时中断")?
}
#[tauri::command]
pub(crate) async fn finish_book_epub(
    window: WebviewWindow,
    storage: State<'_, Exports>,
    id: Uuid,
    length: Option<u64>,
) -> Result<(), String> {
    require_main(&window)?;
    let exports = storage.inner().clone();
    tokio::task::spawn_blocking(move || exports.finish(id, length))
        .await
        .map_err(|_| "完成 EPUB 时中断")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn user_selection_cannot_be_replaced_or_written_out_of_order() {
        let dir = tempfile::tempdir().unwrap();
        let output = dir.path().join("safe.epub");
        let state = Exports::default();
        assert!(state.begin(dir.path().join("x.exe")).is_err());
        assert!(state.begin("relative.epub".into()).is_err());
        let id = state.begin(output.clone()).unwrap();
        assert!(state.begin(dir.path().join("b.epub")).is_err());
        assert!(state.write(Uuid::new_v4(), 0, b"test").is_err());
        assert_eq!(state.write(id, 0, b"test").unwrap(), 4);
        assert!(state.finish(Uuid::new_v4(), None).is_err());
        assert!(state.write(id, 1, b"x").is_err());
        assert!(!output.exists());
        assert_eq!(dir.path().read_dir().unwrap().count(), 0);
        let id = state.begin(output.clone()).unwrap();
        assert!(state.write(id, 0, &vec![0; MAX_CHUNK + 1]).is_err());
        let id = state.begin(output.clone()).unwrap();
        assert!(state.write(id, 0, &[0; 256]).is_ok());
        assert!(state.finish(id, Some(256)).is_err());
        assert!(!output.exists());
        let id = state.begin(output.clone()).unwrap();
        state.write(id, 0, b"partial").unwrap();
        state.finish(id, None).unwrap();
        let id = state.begin(output.clone()).unwrap();
        state.clear();
        assert!(state.write(id, 0, b"lost").is_err());
        assert_eq!(dir.path().read_dir().unwrap().count(), 0);
        assert!(!name_for("../x? y\\z").contains('/'));
    }
    #[test]
    fn only_complete_transfers_are_persisted_and_never_overwrite() {
        let mut mock = vec![0; 58 + 300];
        mock[0..4].copy_from_slice(b"PK\x03\x04");
        mock[26] = 8;
        mock[30..58].copy_from_slice(b"mimetypeapplication/epub+zip");
        mock.extend(b"PK\x05\x06");
        mock.extend([0, 0, 0, 0, 6, 0, 6, 0]);
        mock.extend(300u32.to_le_bytes());
        mock.extend(58u32.to_le_bytes());
        mock.extend((COMMENT.len() as u16).to_le_bytes());
        mock.extend(COMMENT);
        let dir = tempfile::tempdir().unwrap();
        let state = Exports::default();
        for race in [false, true] {
            let target = dir.path().join(format!("{race}.epub"));
            let id = state.begin(target.clone()).unwrap();
            let split = mock.len() / 2;
            state.write(id, 0, &mock[..split]).unwrap();
            assert!(!target.exists());
            state.write(id, split as u64, &mock[split..]).unwrap();
            if race {
                std::fs::write(&target, b"existing").unwrap();
            }
            assert_ne!(state.finish(id, Some(mock.len() as u64)).is_ok(), race);
            assert_eq!(
                std::fs::read(&target).unwrap(),
                if race {
                    b"existing".to_vec()
                } else {
                    mock.clone()
                }
            );
        }
        assert_eq!(dir.path().read_dir().unwrap().count(), 2);
    }
}

// Exercise real WebView2 raw IPC, including custom request headers, on a
// local inert page. No save dialog, network, account or existing file.
#[cfg(all(windows, test))]
#[test]
#[ignore = "opt-in native WebView2 IPC using an isolated profile"]
fn native_epub_stream_from_isolated_webview() {
    use std::time::Duration;
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let mut context = crate::desktop_context();
    context.config_mut().app.windows.clear();
    context.config_mut().build.dev_url = None;
    context.config_mut().identifier = "com.meridian.qa.ebookexport".into();
    let storage = Exports::default();
    let id = storage.begin(root.join("test.epub")).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let app=tauri::Builder::default().any_thread()
        .manage(storage.clone())
        .invoke_handler(super::super::workbench_commands(tauri::generate_handler![write_book_epub,finish_book_epub]))
        .setup(move|app|{
            let _page=WebviewWindowBuilder::new(app,"main",WebviewUrl::App("epub-test.html".into()))
                .visible(false).focused(false).data_directory(root.join("profile"))
                .on_web_resource_request(|_,res|{
                     *res.status_mut()=tauri::http::StatusCode::OK;
                     res.headers_mut().insert("content-type",tauri::http::HeaderValue::from_static("text/html"));
                     *res.body_mut()=std::borrow::Cow::Owned(b"<!doctype html><title>Local EPUB stream QA</title>".to_vec());
                }).build()?;
            let app=app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let run=async{
                    let view=app.get_webview("main").ok_or("no webview")?;
                    for _ in 0..40{
                        if super::inspect_webview(&view,"Boolean(document.title==='Local EPUB stream QA'&&window.__TAURI_INTERNALS__)").await?=="true"{break}
                        tokio::time::sleep(Duration::from_millis(120)).await;
                    }
                    let script=r#"(async()=>{
                        try{
                            const invoke=window.__TAURI_INTERNALS__.invoke;
                            const id='__ID__';
                            const data=new Uint8Array(524288);
                            data[0]=1;data[data.length-1]=254;
                            const n=await invoke('write_book_epub',data,{headers:{'x-meridian-export':id,'x-meridian-offset':'0'}});
                            if(n!==data.length)throw Error('short block');
                            await invoke('finish_book_epub',{id,length:null});
                            window.testResult='ok';
                        }catch(e){window.testResult='error '+String(e).slice(0,128)}
                    })()"#.replace("__ID__",&id.to_string());
                    view.eval(script).map_err(|e|e.to_string())?;
                    for _ in 0..60{
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        let value=super::inspect_webview(&view,"window.testResult||''").await?;
                        if value=="\"ok\""{return Ok::<_,String>(())}
                        if value.contains("error"){return Err(value)}
                    }
                    Err("webview did not acknowledge export".into())
                };
                let out=tokio::time::timeout(Duration::from_secs(18),run).await.unwrap_or_else(|_|Err("timeout".into()));
                let _=tx.send(out);
                app.exit(0);
            });
            Ok(())
        }).build(context).unwrap();
    app.run_return(|_, _| {});
    rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap();
    assert!(storage.0.lock().unwrap().is_none());
    assert!(!dir.path().join("test.epub").exists());
}
