use crate::{
    transport::{imap_error, Imap, TIMEOUT},
    *,
};
use rusqlite::params;
use std::collections::HashSet;

#[derive(Default, Clone, Serialize)]
pub struct SyncProgress {
    pub folder: String,
    pub indexed: usize,
    pub downloaded: usize,
    pub skipped: usize,
    pub warning: Option<String>,
}

impl Mail {
    pub(crate) async fn local_raw(&self, id: String, item: Locator) -> Result<Option<Vec<u8>>> {
        self.access(move |s| s.cached(&id, &item)).await
    }

    pub async fn local_read(&self, id: String, item: Locator) -> Result<Letter> {
        let raw = self
            .local_raw(id, item)
            .await?
            .ok_or("尚未下载正文，请联网刷新或同步")?;
        tokio::task::spawn_blocking(move || message::parse(&raw))
            .await
            .map_err(|_| "邮件解析失败")?
    }

    /// Only single-message moves. A bare EXPUNGE can drop unrelated mail.
    pub async fn relocate(&self, id: String, item: Locator, destination: String) -> Result<()> {
        if destination == item.folder
            || destination.is_empty()
            || destination.len() > 1024
            || destination.chars().any(char::is_control)
        {
            return Err("请选择不同的目标文件夹");
        }
        let remote = item.clone();
        self.command(id.clone(), move |s| {
            Box::pin(async move {
                let uid = inbox::target(s, &remote, true).await?;
                let caps = s.capabilities().await.map_err(imap_error)?;
                if !s
                    .uid_search(format!("UID {uid}"))
                    .await
                    .map_err(imap_error)?
                    .contains(&remote.uid)
                {
                    return Err("原邮件已变化，请刷新");
                }
                if caps.has_str("MOVE") || caps.has_str("IMAP4rev2") {
                    s.uid_mv(&uid, destination)
                        .await
                        .map_err(|_| "移动未获确认，请核对两个文件夹后再操作")?;
                } else if caps.has_str("UIDPLUS") {
                    s.uid_copy(&uid, destination)
                        .await
                        .map_err(|_| "复制未获确认，请先检查目标文件夹")?;
                    s.run_command_and_check_ok(format!(
                        "UID STORE {uid} +FLAGS.SILENT (\\Deleted)"
                    ))
                    .await
                    .map_err(|_| "已复制，未能移除原邮件，请核对两个文件夹")?;
                    s.run_command_and_check_ok(format!("UID EXPUNGE {uid}"))
                        .await
                        .map_err(|_| "已复制，原邮件清理未确认，请核对两个文件夹")?;
                } else {
                    return Err("服务器不支持安全单封移动，请使用网页邮箱");
                }
                if s.uid_search(format!("UID {uid}"))
                    .await
                    .map_err(imap_error)?
                    .contains(&remote.uid)
                {
                    return Err("原邮件仍存在，请核对目标文件夹");
                }
                Ok(())
            })
        })
        .await?;
        self.access(move |s| s.forget(&id, &item)).await
    }

    async fn reconcile(
        &self,
        id: &str,
        folder: String,
        validity: u32,
        seen: HashSet<u32>,
    ) -> Result<()> {
        let account = id.to_owned();
        self.access(move|s|{
            let schema=s.schema(&account)?;
            let db=s.conn()?;
            let err="本机索引核对失败";
            // Background sync may have added newer UIDs since this scan started.
            let highest=seen.iter().copied().max().unwrap_or_default();
            let txn=db.unchecked_transaction().map_err(|_|err)?;
            {
                let mut stmt=txn.prepare(&format!("SELECT uid FROM {schema}.items WHERE account=? AND folder=? AND validity=?")).map_err(|_|err)?;
                let keys=stmt.query_map(params![account,folder,validity],|r|r.get::<_,u32>(0)).map_err(|_|err)?
                    .collect::<rusqlite::Result<Vec<_>>>().map_err(|_|err)?;
                for uid in keys {
                    if uid<=highest && !seen.contains(&uid){
                        txn.execute(&format!("DELETE FROM {schema}.items WHERE account=? AND folder=? AND validity=? AND uid=?"),params![account,folder,validity,uid]).map_err(|_|err)?;
                    }
                }
            }
            txn.commit().map_err(|_|err)
        }).await
    }

    /// Checkpoint each page. Reconcile absent UIDs only after a complete,
    /// stable scan. Interrupted runs retain all successfully downloaded data.
    pub async fn synchronize(
        &self,
        id: String,
        full: bool,
        update: impl Fn(&SyncProgress),
    ) -> Result<SyncProgress> {
        let mut progress = SyncProgress::default();
        let first = self.list(id.clone(), "INBOX".into(), 0).await?;
        let folders = first.folders.clone();
        let mut initial = Some(first);
        let key = id.clone();
        let mut free = self.access(move |s| s.remaining(&key)).await?;
        for f in folders {
            progress.folder = f.name;
            update(&progress);
            let mut page = if let Some(inbox) = initial.take() {
                inbox
            } else {
                match self.list(id.clone(), f.key.clone(), 0).await {
                    Ok(p) => p,
                    Err(e) => {
                        progress.skipped += 1;
                        progress.warning = Some(e.into());
                        continue;
                    }
                }
            };
            let (validity, total) = (page.validity, page.total);
            let mut seen = HashSet::new();
            loop {
                for m in &page.messages {
                    if !seen.insert(m.uid) {
                        continue;
                    }
                    progress.indexed += 1;
                    if !full {
                        continue;
                    }
                    let item = Locator {
                        folder: f.key.clone(),
                        validity,
                        uid: m.uid,
                    };
                    let (key, target) = (id.clone(), item.clone());
                    if self.access(move |s| s.has_body(&key, &target)).await? {
                        continue;
                    }
                    let size = u64::from(m.size.unwrap_or(0));
                    if size > message::MAX_MAIL as u64 || size > free || free == 0 {
                        progress.skipped += 1;
                        progress.warning = Some(
                            if size > message::MAX_MAIL as u64 {
                                "部分邮件超过单封 20 MiB 上限"
                            } else {
                                "部分邮件超出剩余缓存空间"
                            }
                            .into(),
                        );
                        continue;
                    }
                    match self.read(id.clone(), item).await {
                        Ok(l) if l.warning.is_none() => {
                            progress.downloaded += 1;
                            free = free.saturating_sub(size);
                        }
                        Ok(l) => {
                            progress.skipped += 1;
                            progress.warning = l.warning.map(String::from);
                        }
                        Err(e)
                            if e.contains("连接")
                                || e.contains("认证")
                                || e.contains("超时")
                                || e.contains("凭据")
                                || e.contains("证书") =>
                        {
                            return Err(e)
                        }
                        Err(e) => {
                            progress.skipped += 1;
                            progress.warning = Some(e.into());
                        }
                    }
                    update(&progress);
                }
                update(&progress);
                if page.page + 1 >= page.pages {
                    break;
                }
                let next = page.page + 1;
                page = self.list(id.clone(), f.key.clone(), next).await?;
                if page.validity != validity || page.total != total || page.page != next {
                    return Err("同步期间文件夹有变化，已保留进度，请再次同步");
                }
            }
            if seen.len() == total as usize {
                self.reconcile(&id, f.key, validity, seen).await?;
            } else {
                return Err("邮件列表不完整，已保留缓存，请重新同步");
            }
        }
        Ok(progress)
    }

    /// Dedicated IMAP connection, never borrowed by foreground requests.
    pub async fn monitor(&self, id: String, mut changed: impl FnMut(u32, bool)) -> Result<()> {
        let (account, secret, _) = self.access(move |s| s.credential(&id)).await?;
        let mut session = self.transport.imap(&account.identity, &secret).await?;
        drop(secret);
        let mut idle = timeout(TIMEOUT, session.capabilities())
            .await
            .map_err(|_| "后台收信连接超时")?
            .map_err(imap_error)?
            .has_str("IDLE");
        let mut high = None::<(u32, u32)>;
        loop {
            let page = timeout(
                Duration::from_secs(60),
                inbox::list(&mut session, "INBOX", 0),
            )
            .await
            .map_err(|_| "后台收件超时")??;
            let last = high.filter(|(v, _)| *v == page.validity).map(|(_, u)| u);
            let new = page
                .messages
                .iter()
                .filter(|m| last.is_some_and(|u| m.uid > u) && !m.seen)
                .count() as u32;
            let latest = page.messages.first().map_or(0, |m| m.uid);
            high = Some((page.validity, last.unwrap_or(0).max(latest)));
            let key = account.id.clone();
            self.access(move |s| s.index(&key, "INBOX", &page)).await?;
            changed(new, idle);
            if idle {
                match wait_idle(session).await {
                    Ok(s) => session = s,
                    Err(_) => {
                        idle = false;
                        tokio::time::sleep(Duration::from_secs(60)).await;
                        let key = account.id.clone();
                        let (_, secret, _) = self.access(move |s| s.credential(&key)).await?;
                        session = self.transport.imap(&account.identity, &secret).await?;
                    }
                }
            } else {
                tokio::time::sleep(Duration::from_secs(120)).await;
            }
        }
    }
}

async fn wait_idle(session: Imap) -> Result<Imap> {
    use async_imap::extensions::idle::IdleResponse;
    let mut handle = session.idle();
    timeout(TIMEOUT, handle.init())
        .await
        .map_err(|_| "IDLE 超时")?
        .map_err(imap_error)?;
    {
        let (wait, _stop) = handle.wait_with_timeout(Duration::from_secs(15 * 60));
        if matches!(
            timeout(Duration::from_secs(16 * 60), wait)
                .await
                .map_err(|_| "IDLE 超时")?
                .map_err(imap_error)?,
            IdleResponse::ManualInterrupt
        ) {
            return Err("后台连接已中断");
        }
    }
    let s = timeout(TIMEOUT, handle.done())
        .await
        .map_err(|_| "IDLE 超时")?
        .map_err(imap_error)?;
    tokio::time::sleep(Duration::from_secs(3)).await;
    Ok(s)
}
