//! Coordination shared by the loopback and LAN listeners for one root.
//! The loopback listener never uses LAN credentials as its authentication.
use super::share::ShareDeviceStore;
use crate::AppService;
use std::sync::{Arc, RwLock, Weak};
use tokio::sync::{Mutex, OnceCell};
use tokio_util::sync::CancellationToken;

/// The desktop supplies its OS credential store. Embedders that have no
/// secure storage can still pair for this process, without a plaintext backup.
pub trait SyncSecrets: Send + Sync {
    fn store(&self, name: &str, secret: &[u8]) -> Result<(), String>;
    fn read(&self, name: &str) -> Result<Vec<u8>, String>;
    fn delete(&self, name: &str) -> Result<(), String>;
}

#[derive(Default)]
pub(super) struct SessionSecrets(RwLock<std::collections::HashMap<String, Vec<u8>>>);

impl SyncSecrets for SessionSecrets {
    fn store(&self, name: &str, secret: &[u8]) -> Result<(), String> {
        self.0
            .write()
            .map_err(|_| "同步凭据不可用")?
            .insert(name.to_string(), secret.to_vec());
        Ok(())
    }
    fn read(&self, name: &str) -> Result<Vec<u8>, String> {
        self.0
            .read()
            .map_err(|_| "同步凭据不可用")?
            .get(name)
            .cloned()
            .ok_or_else(|| "此会话没有同步凭据，请重新配对".into())
    }
    fn delete(&self, name: &str) -> Result<(), String> {
        if let Some(mut secret) = self.0.write().map_err(|_| "同步凭据不可用")?.remove(name)
        {
            secret.fill(0);
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct GroupSync {
    devices: RwLock<Weak<ShareDeviceStore>>,
    listener: RwLock<Option<CancellationToken>>,
    pub root: OnceCell<String>,
    pub changes: Mutex<()>,
    updates: std::sync::OnceLock<tokio::sync::broadcast::Sender<String>>,
}

impl GroupSync {
    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<String> {
        self.updates
            .get_or_init(|| tokio::sync::broadcast::channel(256).0)
            .subscribe()
    }
    pub fn changed(&self, group: &str) {
        if let Some(tx) = self.updates.get() {
            let _ = tx.send(group.into());
        }
    }
    pub fn attach(&self, devices: &Arc<ShareDeviceStore>) {
        *self.devices.write().unwrap_or_else(|e| e.into_inner()) = Arc::downgrade(devices);
    }
    pub fn devices(&self) -> Option<Arc<ShareDeviceStore>> {
        self.devices.read().ok()?.upgrade()
    }
    pub fn activate(&self, cancellation: CancellationToken) {
        *self.listener.write().unwrap_or_else(|e| e.into_inner()) = Some(cancellation);
    }
    pub fn online(&self) -> bool {
        self.listener
            .read()
            .is_ok_and(|v| v.as_ref().is_some_and(|c| !c.is_cancelled()))
    }
}

impl AppService {
    pub fn group_sync(&self) -> &GroupSync {
        &self.inner.group_sync
    }
}
