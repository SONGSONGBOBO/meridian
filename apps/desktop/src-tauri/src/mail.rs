//! Only registered on the workbench window. LAN, standalone web, and Vision
//! never receive these commands, account metadata or message change events.
use base64::{engine::general_purpose::STANDARD, Engine};
use meridian_mail::{
    Account, Check, Draft, File, Identity, Letter, Locator, Mail, Mark, Page, Provider, Result,
};
use serde::{Deserialize, Serialize};
use std::{
    io::Write,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::State;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Home {
    providers: &'static [Provider],
    accounts: Vec<Account>,
    can_remember: bool,
}

#[tauri::command]
pub(super) async fn mail_home(mail: State<'_, Mail>) -> Result<Home> {
    Ok(Home {
        providers: meridian_mail::PROVIDERS,
        accounts: mail.accounts().await?,
        can_remember: meridian_mail::CAN_REMEMBER,
    })
}

#[tauri::command]
pub(super) fn mail_help(provider: String) -> Result<()> {
    let url = meridian_mail::provider(&provider)?
        .help
        .ok_or("没有可用的帮助链接")?;
    #[cfg(windows)]
    let opener = "explorer";
    #[cfg(target_os = "macos")]
    let opener = "open";
    #[cfg(not(any(windows, target_os = "macos")))]
    let opener = "xdg-open";
    std::process::Command::new(opener)
        .arg(url)
        .spawn()
        .map_err(|_| "无法打开浏览器")?;
    Ok(())
}

#[derive(Default)]
pub(super) struct Privacy(Mutex<Option<Instant>>);

impl Privacy {
    // Refresh during setup. Let the watcher observe the last copy without
    // recording it, even if the window closes between two 900ms samples.
    fn set(&self, active: bool) {
        let duration = if active {
            Duration::from_secs(120)
        } else {
            Duration::from_millis(2100)
        };
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now() + duration);
    }

    #[cfg(feature = "clipboard")]
    pub(super) fn suppress(&self, text: &str) -> bool {
        let val = text.trim();
        // QQ/NetEase codes may have been copied just before opening the form.
        (val.len() == 16 && val.bytes().all(|b| b.is_ascii_alphanumeric()))
            || self
                .0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_some_and(|until| until > Instant::now())
    }
}

#[tauri::command]
pub(super) fn mail_privacy(privacy: State<'_, Privacy>, active: bool) {
    privacy.set(active);
}

#[tauri::command]
pub(super) async fn mail_check(
    mail: State<'_, Mail>,
    identity: Identity,
    secret: String,
) -> Result<Check> {
    mail.check(identity, secret).await
}

#[tauri::command]
pub(super) async fn mail_recheck(mail: State<'_, Mail>, id: String) -> Result<Check> {
    mail.recheck(id).await
}

#[tauri::command]
pub(super) fn mail_discard(mail: State<'_, Mail>, ticket: String) {
    mail.discard(&ticket);
}

#[tauri::command]
pub(super) async fn mail_accept(
    app: tauri::AppHandle,
    mail: State<'_, Mail>,
    ticket: String,
    remember: bool,
    replace: Option<String>,
    expires: Option<String>,
) -> Result<Account> {
    let a = mail.accept(ticket, remember, replace, expires).await?;
    super::mail_jobs::stop(&app, &a.id);
    super::mail_jobs::restore(&app, a.id.clone()).await;
    Ok(a)
}

#[tauri::command]
pub(super) async fn mail_remove(
    app: tauri::AppHandle,
    mail: State<'_, Mail>,
    id: String,
) -> Result<()> {
    super::mail_jobs::stop(&app, &id);
    mail.remove(id).await
}

#[tauri::command]
pub(super) async fn mail_list(
    mail: State<'_, Mail>,
    id: String,
    folder: String,
    page: u32,
) -> Result<Page> {
    mail.list(id, folder, page).await
}

#[tauri::command]
pub(super) async fn mail_read(mail: State<'_, Mail>, id: String, item: Locator) -> Result<Letter> {
    mail.read(id, item).await
}

#[tauri::command]
pub(super) async fn mail_mark(
    mail: State<'_, Mail>,
    id: String,
    item: Locator,
    mark: Mark,
    value: bool,
) -> Result<()> {
    mail.mark(id, item, mark, value).await
}

#[tauri::command]
pub(super) async fn mail_download(
    mail: State<'_, Mail>,
    id: String,
    item: Locator,
    index: usize,
) -> Result<bool> {
    let file = mail.attachment(id, item, index).await?;
    let Some(target) = rfd::AsyncFileDialog::new()
        .set_title("保存邮件附件")
        .set_file_name(&file.name)
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let path = target.path().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let err = "附件保存失败，请检查目录和剩余空间";
        let mut temp =
            tempfile::NamedTempFile::new_in(path.parent().ok_or(err)?).map_err(|_| err)?;
        temp.write_all(&file.bytes).map_err(|_| err)?;
        temp.persist_noclobber(path)
            .map_err(|_| "保存失败，请选择未使用的文件名")?;
        Ok(true)
    })
    .await
    .map_err(|_| "保存任务失败")?
}

#[tauri::command]
pub(super) async fn mail_search(
    mail: State<'_, Mail>,
    query: meridian_mail::LocalQuery,
) -> Result<meridian_mail::LocalPage> {
    mail.search(query).await
}
#[tauri::command]
pub(super) async fn mail_local_read(
    mail: State<'_, Mail>,
    id: String,
    item: Locator,
) -> Result<Letter> {
    mail.local_read(id, item).await
}
#[tauri::command]
pub(super) async fn mail_notes(
    mail: State<'_, Mail>,
    id: String,
    key: Option<String>,
) -> Result<Vec<meridian_mail::Note>> {
    mail.notes(id, key).await
}
#[tauri::command]
pub(super) async fn mail_save_note(
    mail: State<'_, Mail>,
    id: String,
    key: String,
    note: Option<meridian_mail::Note>,
) -> Result<()> {
    mail.save_note(id, key, note).await
}
#[tauri::command]
pub(super) async fn mail_cache_clear(mail: State<'_, Mail>, id: String) -> Result<()> {
    mail.clear_cache(id).await
}
#[tauri::command]
pub(super) async fn mail_relocate(
    mail: State<'_, Mail>,
    id: String,
    item: Locator,
    destination: String,
) -> Result<()> {
    mail.relocate(id, item, destination).await
}
#[tauri::command]
pub(super) async fn mail_forward_files(
    mail: State<'_, Mail>,
    id: String,
    item: Locator,
    indices: Vec<usize>,
) -> Result<Vec<Upload>> {
    if indices.len() > 10 {
        return Err("一次最多添加十个附件");
    }
    let mut files = Vec::new();
    let mut total = 0;
    for index in indices {
        let file = mail.attachment(id.clone(), item.clone(), index).await?;
        total += file.bytes.len();
        if total > 10 * 1024 * 1024 {
            return Err("附件合计超过 10 MiB");
        }
        files.push(Upload {
            name: file.name,
            data: STANDARD.encode(file.bytes),
        });
    }
    Ok(files)
}

#[derive(Deserialize, Serialize)]
pub(super) struct Upload {
    name: String,
    data: String,
}

#[tauri::command]
pub(super) async fn mail_send(
    mail: State<'_, Mail>,
    id: String,
    draft: Draft,
    files: Vec<Upload>,
) -> Result<bool> {
    if files.len() > 10 || files.iter().map(|u| u.data.len()).sum::<usize>() > 14 * 1024 * 1024 {
        return Err("最多 10 个附件，合计上限 10 MiB");
    }
    let files = files
        .into_iter()
        .map(|u| {
            Ok(File {
                name: u.name,
                bytes: STANDARD.decode(u.data).map_err(|_| "无法读取附件")?,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    mail.send(id, draft, files).await
}

#[cfg(all(test, feature = "clipboard"))]
#[test]
fn authorization_copies_are_not_recorded() {
    let guard = Privacy::default();
    assert!(!guard.suppress("normal text"));
    assert!(guard.suppress(" abcdefghijklmnop "));
    guard.set(true);
    assert!(guard.suppress("different-length password"));
    guard.set(false);
    assert!(guard.suppress("different-length password"));
}
