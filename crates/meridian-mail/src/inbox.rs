use crate::{
    message::{self, Header, MAX_MAIL},
    transport::{imap_error, Imap},
    Result,
};
use async_imap::types::{Fetch, Flag, Mailbox, NameAttribute};
use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone)]
pub struct Folder {
    pub key: String,
    pub trash: bool,
    pub name: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Summary {
    pub uid: u32,
    pub size: Option<u32>,
    pub seen: bool,
    pub starred: bool,
    #[serde(flatten)]
    pub header: Header,
}

#[derive(Serialize, Clone)]
pub struct Page {
    pub folders: Vec<Folder>,
    pub messages: Vec<Summary>,
    pub total: u32,
    pub validity: u32,
    pub page: u32,
    pub pages: u32,
}

#[derive(Deserialize, Serialize, Clone)]
pub struct Locator {
    pub folder: String,
    pub validity: u32,
    pub uid: u32,
}

#[derive(Deserialize, Copy, Clone)]
#[serde(rename_all = "camelCase")]
pub enum Mark {
    Seen,
    Starred,
}

const PAGE_SIZE: u32 = 30;
const CHANGED: &str = "邮件或文件夹已经变化，请刷新列表";
const TOO_LARGE: &str = "整封邮件超过 20 MiB，请在网页邮箱中读取";

// Modified UTF-7 is still the wire format on many IMAP4rev1 servers.
// Keep the original name as the key, including for non-standard UTF-8 names.
fn display_name(raw: &str) -> String {
    if raw.eq_ignore_ascii_case("inbox") {
        return "收件箱".to_owned();
    }
    let mut decoded = String::new();
    let mut rest = raw;
    while let Some((head, tail)) = rest.split_once('&') {
        let Some((token, next)) = tail.split_once('-') else {
            break;
        };
        decoded.push_str(head);
        if token.is_empty() {
            decoded.push('&');
        } else {
            let Ok(bytes) = STANDARD_NO_PAD.decode(token.replace(',', "/")) else {
                return raw.to_owned();
            };
            if bytes.len() % 2 != 0 {
                return raw.to_owned();
            }
            let words: Vec<_> = bytes
                .as_chunks::<2>()
                .0
                .iter()
                .map(|b| u16::from_be_bytes([b[0], b[1]]))
                .collect();
            let Ok(s) = String::from_utf16(&words) else {
                return raw.to_owned();
            };
            decoded.push_str(&s);
        }
        rest = next;
    }
    decoded.push_str(rest);
    decoded
}

fn valid_folder(name: &str) -> bool {
    !name.is_empty() && name.len() <= 1024 && !name.chars().any(char::is_control)
}

pub(crate) async fn open(session: &mut Imap, name: &str, write: bool) -> Result<Mailbox> {
    if !valid_folder(name) {
        return Err("文件夹名称无效");
    }
    let m = if write {
        session.select(name).await
    } else {
        session.examine(name).await
    }
    .map_err(imap_error)?;
    if m.uid_validity.unwrap_or(0) == 0 {
        return Err(CHANGED);
    }
    Ok(m)
}

pub(crate) async fn target(session: &mut Imap, item: &Locator, write: bool) -> Result<String> {
    let folder = open(session, &item.folder, write).await?;
    if folder.uid_validity != Some(item.validity) || item.uid == 0 {
        return Err(CHANGED);
    }
    Ok(item.uid.to_string())
}

fn summary(fetch: &Fetch) -> Option<Summary> {
    Some(Summary {
        uid: fetch.uid?,
        size: fetch.size,
        seen: fetch.flags().any(|f| f == Flag::Seen),
        starred: fetch.flags().any(|f| f == Flag::Flagged),
        header: message::summary(fetch.header()?),
    })
}

pub(crate) async fn list(session: &mut Imap, name: &str, page: u32) -> Result<Page> {
    let mut folders = vec![Folder {
        key: "INBOX".into(),
        trash: false,
        name: "收件箱".into(),
    }];
    {
        let mut stream = session
            .list(Some(""), Some("\"*\""))
            .await
            .map_err(imap_error)?;
        while let Some(f) = stream.try_next().await.map_err(imap_error)? {
            let key = f.name();
            if !valid_folder(key)
                || key.eq_ignore_ascii_case("INBOX")
                || f.attributes().contains(&NameAttribute::NoSelect)
            {
                continue;
            }
            if folders.len() >= 1000 {
                return Err("文件夹过多，无法载入");
            }
            folders.push(Folder {
                key: key.into(),
                trash: f.attributes().contains(&NameAttribute::Trash)
                    || matches!(
                        display_name(key).to_lowercase().as_str(),
                        "trash"
                            | "deleted messages"
                            | "deleted items"
                            | "已删除"
                            | "废纸篓"
                            | "回收站"
                    ),
                name: display_name(key),
            });
        }
    }
    let m = open(session, name, false).await?;
    let pages = m.exists.div_ceil(PAGE_SIZE).max(1);
    let page = page.min(pages - 1);
    let end = m.exists - page * PAGE_SIZE;
    let mut messages = Vec::new();
    if end != 0 {
        let range = format!("{}:{end}", end.saturating_sub(PAGE_SIZE - 1).max(1));
        let mut stream = session
            .fetch(range, "(UID FLAGS RFC822.SIZE BODY.PEEK[HEADER]<0.65536>)")
            .await
            .map_err(imap_error)?;
        while let Some(f) = stream.try_next().await.map_err(imap_error)? {
            if let Some(s) = summary(&f) {
                messages.push(s);
                if messages.len() > PAGE_SIZE as usize {
                    return Err(CHANGED);
                }
            }
        }
        if messages.is_empty() {
            return Err("服务器未返回邮件头，请刷新或检查 IMAP 权限");
        }
        messages.sort_by_key(|s| std::cmp::Reverse(s.uid));
    }
    Ok(Page {
        folders,
        messages,
        total: m.exists,
        validity: m.uid_validity.unwrap(),
        page,
        pages,
    })
}

pub(crate) async fn raw(session: &mut Imap, item: &Locator) -> Result<Vec<u8>> {
    let uid = target(session, item, false).await?;
    let mut size = None;
    {
        let mut stream = session
            .uid_fetch(&uid, "(UID RFC822.SIZE)")
            .await
            .map_err(imap_error)?;
        while let Some(f) = stream.try_next().await.map_err(imap_error)? {
            if f.uid == Some(item.uid) {
                size = f.size.or(size);
            }
        }
    }
    let size = size.ok_or(CHANGED)? as usize;
    if size > MAX_MAIL {
        return Err(TOO_LARGE);
    }
    let query = format!("(UID BODY.PEEK[]<0.{}>)", MAX_MAIL + 1);
    let mut stream = session.uid_fetch(&uid, query).await.map_err(imap_error)?;
    let mut body = None;
    while let Some(f) = stream.try_next().await.map_err(imap_error)? {
        if f.uid == Some(item.uid) {
            if let Some(bytes) = f.body() {
                if bytes.len() > MAX_MAIL {
                    return Err(TOO_LARGE);
                }
                if bytes.len() < size {
                    return Err("邮件下载不完整，请重试");
                }
                body = Some(bytes.to_vec());
            }
        }
    }
    body.ok_or(CHANGED)
}

pub(crate) async fn mark(
    session: &mut Imap,
    item: &Locator,
    mark: Mark,
    value: bool,
) -> Result<()> {
    let uid = target(session, item, true).await?;
    let (name, flag) = match mark {
        Mark::Seen => ("Seen", Flag::Seen),
        Mark::Starred => ("Flagged", Flag::Flagged),
    };
    let op = if value { '+' } else { '-' };
    let mut stream = session
        .uid_store(uid, format!("{op}FLAGS (\\{name})"))
        .await
        .map_err(imap_error)?;
    let mut applied = false;
    while let Some(f) = stream.try_next().await.map_err(imap_error)? {
        if f.uid == Some(item.uid) {
            applied = f.flags().any(|f| f == flag) == value;
        }
    }
    if applied {
        Ok(())
    } else {
        Err("未确认标记变更，请刷新列表")
    }
}
