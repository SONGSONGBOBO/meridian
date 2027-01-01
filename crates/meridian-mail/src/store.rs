//! Only account metadata belongs in SQLite. Never use a plaintext fallback.
use crate::{Account, Identity, Result, Secret, SessionCache};
use rusqlite::{params, Connection};
use std::{collections::BTreeMap, path::PathBuf, sync::Arc};
use uuid::Uuid;

const STORAGE: &str = "无法读写本机邮箱账号目录";
const LOCKED: &str = "无法读取系统凭据，请解锁或重新验证该账号";
pub const CAN_REMEMBER: bool = cfg!(any(windows, target_os = "macos"));

pub(crate) trait Vault: Send {
    fn read(&self, key: &str) -> Result<Secret>;
    fn put(&self, key: &str, secret: &str) -> Result<()>;
    fn remove(&self, key: &str) -> Result<()>;
}
pub(crate) struct OsVault;

#[cfg(any(windows, target_os = "macos"))]
fn entry(key: &str) -> Result<keyring::Entry> {
    keyring::Entry::new("com.meridian.workbench.mail", key).map_err(|_| LOCKED)
}

#[cfg(any(windows, target_os = "macos"))]
impl Vault for OsVault {
    fn read(&self, key: &str) -> Result<Secret> {
        entry(key)?
            .get_password()
            .map(Secret::new)
            .map_err(|_| LOCKED)
    }

    fn put(&self, key: &str, secret: &str) -> Result<()> {
        entry(key)?
            .set_password(secret)
            .map_err(|_| "写入系统凭据失败，可改为仅本次登录")
    }

    fn remove(&self, key: &str) -> Result<()> {
        match entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("无法删除系统凭据，请解锁后重试"),
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
impl Vault for OsVault {
    fn read(&self, _: &str) -> Result<Secret> {
        Err(LOCKED)
    }
    fn put(&self, _: &str, _: &str) -> Result<()> {
        Err("当前系统仅支持本次登录")
    }
    fn remove(&self, _: &str) -> Result<()> {
        Err(LOCKED)
    }
}

impl Account {
    // Bind the vault lookup to the exact identity, including both TLS hostnames.
    // Changing the metadata file must never redirect a previously saved credential.
    fn key(&self) -> String {
        use sha2::{Digest, Sha256};
        let bytes = serde_json::to_vec(&self.identity.bound()).expect("JSON string fields");
        format!("{}-{:x}", self.id, Sha256::digest(bytes))
    }
}

pub(crate) struct Store {
    path: PathBuf,
    pub(crate) db: Option<Connection>,

    pub(crate) accounts: BTreeMap<String, Account>,
    sessions: BTreeMap<String, Arc<SessionCache>>,
    temporary: BTreeMap<String, Secret>,
    vault: Box<dyn Vault>,
}

impl Store {
    pub(crate) fn new(path: PathBuf, vault: Box<dyn Vault>) -> Self {
        Self {
            path,
            db: None,

            accounts: BTreeMap::new(),
            sessions: BTreeMap::new(),
            temporary: BTreeMap::new(),
            vault,
        }
    }

    pub(crate) fn load(&mut self) -> Result<()> {
        if self.db.is_some() {
            return Ok(());
        }
        std::fs::create_dir_all(&self.path).map_err(|_| STORAGE)?;
        let db = Connection::open(self.path.join("mail.sqlite")).map_err(|_| STORAGE)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS accounts (
            id TEXT PRIMARY KEY NOT NULL, address TEXT NOT NULL UNIQUE COLLATE NOCASE,
            identity TEXT NOT NULL, expires TEXT
        );",
        )
        .map_err(|_| STORAGE)?;
        let mut accounts = BTreeMap::new();
        {
            let mut stmt = db
                .prepare("SELECT id, identity, expires FROM accounts")
                .map_err(|_| STORAGE)?;
            let mut rows = stmt.query([]).map_err(|_| STORAGE)?;
            while let Some(r) = rows.next().map_err(|_| STORAGE)? {
                let id: String = r.get(0).map_err(|_| STORAGE)?;
                Uuid::parse_str(&id).map_err(|_| STORAGE)?;
                let identity: Identity =
                    serde_json::from_str(&r.get::<_, String>(1).map_err(|_| STORAGE)?)
                        .map_err(|_| STORAGE)?;
                accounts.insert(
                    id.clone(),
                    Account {
                        id,
                        identity: identity.checked()?,
                        remembered: true,
                        expires: r.get(2).map_err(|_| STORAGE)?,
                    },
                );
            }
        }
        crate::local::init(&db)?;
        self.db = Some(db);
        self.accounts = accounts;
        Ok(())
    }

    pub(crate) fn accounts(&self) -> Vec<Account> {
        self.accounts.values().cloned().collect()
    }

    pub(crate) fn session(&mut self, id: &str) -> Result<Arc<SessionCache>> {
        if !self.accounts.contains_key(id) {
            return Err("邮箱账号已移除");
        }
        Ok(self.sessions.entry(id.to_owned()).or_default().clone())
    }
    pub(crate) fn credential(&mut self, id: &str) -> Result<(Account, Secret, Arc<SessionCache>)> {
        let a = self.accounts.get(id).ok_or("邮箱账号已移除")?;
        let secret = if a.remembered {
            self.vault.read(&a.key())?
        } else {
            self.temporary.get(id).ok_or(LOCKED)?.clone()
        };
        let session = self.sessions.entry(a.id.clone()).or_default().clone();
        Ok((a.clone(), secret, session))
    }

    pub(crate) fn save(
        &mut self,
        identity: Identity,
        password: Secret,
        remember: bool,
        replace: Option<String>,
        expires: Option<String>,
        session: SessionCache,
    ) -> Result<Account> {
        let old = match &replace {
            Some(id) => {
                let old = self.accounts.get(id).ok_or("账号已经移除，请重新添加")?;
                if identity.bound() != old.identity.bound() {
                    return Err("更新凭据不能更换邮箱或服务器");
                }
                Some(old)
            }
            None => {
                if self
                    .accounts
                    .values()
                    .any(|a| a.identity.address.eq_ignore_ascii_case(&identity.address))
                {
                    return Err("该邮箱已添加，请选择更新凭据");
                }
                None
            }
        };
        let id = replace.unwrap_or_else(|| Uuid::new_v4().to_string());
        let a = Account {
            id: id.clone(),
            identity,
            remembered: remember,
            expires,
        };
        if remember || old.is_some_and(|o| o.remembered) {
            let txn = self
                .db
                .as_mut()
                .ok_or(STORAGE)?
                .transaction()
                .map_err(|_| STORAGE)?;
            let key = a.key();
            let previous = if old.is_some_and(|o| o.remembered) {
                self.vault.read(&key).ok()
            } else {
                None
            };
            if remember {
                txn.execute(
                    "INSERT INTO accounts VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(id) DO UPDATE SET expires=excluded.expires, identity=excluded.identity",
                    params![
                        id,
                        a.identity.address,
                        serde_json::to_string(&a.identity).map_err(|_| STORAGE)?,
                        a.expires
                    ],
                )
                .map_err(|_| STORAGE)?;
                if old.is_some_and(|o| !o.remembered) {
                    crate::local::transfer(&txn, &id, true)?;
                }
                self.vault.put(&key, &password)?;
            } else {
                txn.execute("DELETE FROM accounts WHERE id=?1", [&id])
                    .map_err(|_| STORAGE)?;
                crate::local::transfer(&txn, &id, false)?;
                self.vault.remove(&key)?;
            }
            if txn.commit().is_err() {
                if let Some(value) = previous {
                    self.vault.put(&key, &value)?;
                } else if remember {
                    self.vault.remove(&key)?;
                }
                return Err(STORAGE);
            }
        }
        if remember {
            self.temporary.remove(&id);
        } else {
            self.temporary.insert(id.clone(), password);
        }
        self.sessions.insert(id.clone(), Arc::new(session));
        self.accounts.insert(id, a.clone());
        Ok(a)
    }

    pub(crate) fn remove(&mut self, id: &str) -> Result<()> {
        let a = self.accounts.get(id).ok_or("邮箱账号已移除")?;
        if a.remembered {
            let txn = self
                .db
                .as_mut()
                .ok_or(STORAGE)?
                .transaction()
                .map_err(|_| STORAGE)?;
            txn.execute("DELETE FROM accounts WHERE id=?1", [id])
                .map_err(|_| STORAGE)?;
            crate::local::erase(&txn, id)?;
            self.vault.remove(&a.key())?;
            txn.commit().map_err(|_| STORAGE)?;
        }
        if !a.remembered {
            crate::local::erase(self.db.as_ref().ok_or(STORAGE)?, id)?;
        }
        self.temporary.remove(id);
        self.sessions.remove(id);
        self.accounts.remove(id);
        Ok(())
    }
}
