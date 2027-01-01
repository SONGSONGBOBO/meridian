//! Desktop-only IMAP and SMTP client. No HTTP handlers or shared event stream.
mod inbox;
mod local;
mod sync;
pub use local::{LocalPage, LocalQuery, Note, Preferences};
pub use sync::SyncProgress;
mod message;
mod providers;
mod store;
mod transport;

use futures_util::future::BoxFuture;
use serde::Serialize;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use store::{OsVault, Store};
use tokio::time::timeout;
use transport::{Imap, Transport};
use zeroize::Zeroizing;

pub use inbox::{Locator, Mark, Page};
pub use message::{Draft, File, Letter};
pub use providers::{provider, Identity, Provider, PROVIDERS};
pub use store::CAN_REMEMBER;
pub use transport::check_greeting;

pub type Result<T> = std::result::Result<T, &'static str>;
type Secret = Zeroizing<String>;

#[derive(Clone, Serialize)]
pub struct Account {
    pub id: String,
    pub identity: Identity,
    pub remembered: bool,
    pub expires: Option<String>,
}

#[derive(Serialize)]
pub struct Check {
    pub imap: Option<&'static str>,
    pub smtp: Option<&'static str>,
    pub ticket: Option<String>,
}

const TICKET_LIFETIME: Duration = Duration::from_secs(180);
const EXPIRED: &str = "验证已过期，请重新验证";

struct Pending {
    ticket: String,
    created: Instant,
    identity: Identity,
    secret: Secret,
    session: Option<Imap>,
}

// Serialize commands on each authenticated stream. An interrupted or failed
// exchange drops the stream so its unconsumed replies cannot affect later work.
#[derive(Default)]
struct SessionCache(tokio::sync::Mutex<Option<(Instant, Imap)>>);

pub struct Mail {
    store: Arc<Mutex<Store>>,
    pending: Arc<Mutex<Option<Pending>>>,
    transport: Transport,
    connections: tokio::sync::Semaphore,
    check_generation: std::sync::atomic::AtomicU64,
}

impl Mail {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            store: Arc::new(Mutex::new(Store::new(
                data_dir.join("mail-v1"),
                Box::new(OsVault),
            ))),
            pending: Arc::default(),
            transport: Transport::default(),
            connections: tokio::sync::Semaphore::new(4),
            check_generation: std::sync::atomic::AtomicU64::new(0),
        }
    }

    async fn access<T: Send + 'static>(
        &self,
        op: impl FnOnce(&mut Store) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        tokio::task::spawn_blocking({
            let store = self.store.clone();
            move || {
                let mut guard = store.lock().map_err(|_| "本机账号目录不可用")?;
                guard.load()?;
                op(&mut guard)
            }
        })
        .await
        .map_err(|_| "读取本机账号失败")?
    }

    pub async fn accounts(&self) -> Result<Vec<Account>> {
        self.access(|s| Ok(s.accounts())).await
    }

    pub async fn remove(&self, id: String) -> Result<()> {
        self.access(move |s| s.remove(&id)).await
    }

    pub fn discard(&self, ticket: &str) {
        if let Ok(mut slot) = self.pending.lock() {
            if slot.as_ref().is_some_and(|p| p.ticket == ticket) {
                *slot = None;
            }
        }
    }

    async fn probe(&self, identity: &Identity, secret: &str) -> Result<(Check, Option<Imap>)> {
        let _permit = self
            .connections
            .try_acquire()
            .map_err(|_| "当前连接较多，请稍后再试")?;
        let (imap, smtp) = tokio::join!(
            self.transport.check_imap(identity, secret),
            self.transport.check_smtp(identity, secret)
        );
        let report = Check {
            imap: imap.as_ref().err().copied(),
            smtp: smtp.err(),
            ticket: None,
        };
        Ok((report, imap.ok()))
    }

    /// Test saved credentials without exposing a secret or issuing a save ticket.
    pub async fn recheck(&self, id: String) -> Result<Check> {
        let (account, secret, cache) = self.access(move |s| s.credential(&id)).await?;
        let mut slot = cache.0.lock().await;
        let (report, session) = self.probe(&account.identity, &secret).await?;
        *slot = session.map(|s| (Instant::now(), s));
        Ok(report)
    }

    /// The UI must accept the exact tested identity before it can be saved.
    pub async fn check(&self, identity: Identity, secret: String) -> Result<Check> {
        use std::sync::atomic::Ordering::SeqCst;
        let secret = Secret::new(secret);
        let identity = identity.checked()?;
        if secret.trim().is_empty() || secret.len() > 1024 || secret.chars().any(char::is_control) {
            return Err("请检查授权码或密码，不能包含换行或控制字符");
        }
        let generation = {
            let mut slot = self.pending.lock().map_err(|_| EXPIRED)?;
            *slot = None;
            self.check_generation.fetch_add(1, SeqCst).wrapping_add(1)
        };
        let (mut report, session) = self.probe(&identity, &secret).await?;
        let mut slot = self.pending.lock().map_err(|_| EXPIRED)?;
        if generation != self.check_generation.load(SeqCst) {
            return Err(EXPIRED);
        }
        if report.imap.is_none() || report.smtp.is_none() {
            let ticket = uuid::Uuid::new_v4().to_string();
            report.ticket = Some(ticket.clone());
            *slot = Some(Pending {
                ticket: ticket.clone(),
                created: Instant::now(),
                secret,
                identity,
                session,
            });
            let pending = Arc::downgrade(&self.pending);
            tokio::spawn(async move {
                tokio::time::sleep(TICKET_LIFETIME).await;
                if let Some(arc) = pending.upgrade() {
                    if let Ok(mut slot) = arc.lock() {
                        if slot.as_ref().is_some_and(|p| p.ticket == ticket) {
                            *slot = None;
                        }
                    }
                }
            });
        }
        Ok(report)
    }

    pub async fn accept(
        &self,
        ticket: String,
        remember: bool,
        replace: Option<String>,
        expires: Option<String>,
    ) -> Result<Account> {
        if let Some(date) = &expires {
            chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")
                .map_err(|_| "授权到期日格式不正确")?;
        }
        let pending = {
            let mut slot = self.pending.lock().map_err(|_| EXPIRED)?;
            if !slot
                .as_ref()
                .is_some_and(|p| p.ticket == ticket && p.created.elapsed() < TICKET_LIFETIME)
            {
                return Err(EXPIRED);
            }
            slot.take().ok_or(EXPIRED)?
        };
        let session = SessionCache(tokio::sync::Mutex::new(
            pending.session.map(|s| (pending.created, s)),
        ));
        self.access(move |s| {
            s.save(
                pending.identity,
                pending.secret,
                remember,
                replace,
                expires,
                session,
            )
        })
        .await
    }

    async fn command<T>(
        &self,
        id: String,
        op: impl for<'s> FnOnce(&'s mut Imap) -> BoxFuture<'s, Result<T>>,
    ) -> Result<T> {
        let _permit = self
            .connections
            .try_acquire()
            .map_err(|_| "当前连接较多，请稍后再试")?;
        let key = id.clone();
        let cache = self.access(move |s| s.session(&key)).await?;
        let mut slot = cache.0.lock().await;
        let mut session = match slot.take() {
            Some((when, session)) if when.elapsed() < Duration::from_secs(120) => session,
            _ => {
                let (a, secret, current) = self.access(move |s| s.credential(&id)).await?;
                if !Arc::ptr_eq(&current, &cache) {
                    return Err("账号凭据已更新，请刷新");
                }
                self.transport.imap(&a.identity, &secret).await?
            }
        };
        let result = timeout(Duration::from_secs(60), op(&mut session))
            .await
            .map_err(|_| "收件操作超时")??;
        *slot = Some((Instant::now(), session));
        Ok(result)
    }

    pub async fn list(&self, id: String, folder: String, page: u32) -> Result<Page> {
        let key = folder.clone();
        let p = self
            .command(id.clone(), move |s| {
                Box::pin(async move { inbox::list(s, &key, page).await })
            })
            .await?;
        self.access(move |s| {
            s.index(&id, &folder, &p)?;
            Ok(p)
        })
        .await
    }

    async fn raw(&self, id: String, item: Locator) -> Result<Vec<u8>> {
        self.command(id, move |s| {
            Box::pin(async move { inbox::raw(s, &item).await })
        })
        .await
    }

    pub async fn read(&self, id: String, item: Locator) -> Result<Letter> {
        let raw = self.raw(id.clone(), item.clone()).await?;
        self.access(move |s| {
            let mut letter = message::parse(&raw)?;
            if let Err(e) = s.cache_raw(&id, &item, &raw, &letter) {
                letter.warning = Some(e);
            }
            Ok(letter)
        })
        .await
    }

    pub async fn attachment(&self, id: String, item: Locator, index: usize) -> Result<File> {
        let raw = match self.local_raw(id.clone(), item.clone()).await? {
            Some(raw) => raw,
            None => self.raw(id, item).await?,
        };
        tokio::task::spawn_blocking(move || message::attachment(&raw, index))
            .await
            .map_err(|_| "附件解析失败")?
    }

    pub async fn mark(&self, id: String, item: Locator, mark: Mark, value: bool) -> Result<()> {
        let remote = item.clone();
        self.command(id.clone(), move |s| {
            Box::pin(async move { inbox::mark(s, &remote, mark, value).await })
        })
        .await?;
        self.access(move |s| s.set_flag(&id, &item, mark, value))
            .await
    }

    pub async fn send(&self, id: String, draft: Draft, files: Vec<File>) -> Result<bool> {
        let (a, secret, _) = self.access(move |s| s.credential(&id)).await?;
        let message = message::compose(&a.identity.address, draft, files)?;
        let raw = message.formatted();
        self.transport.send(&a.identity, &secret, message).await?;
        // A failed local save must never turn an accepted SMTP submission into a retry.
        Ok(self.access(move |s| s.sent(&a.id, raw)).await.is_ok())
    }
}

#[cfg(test)]
mod tests;
