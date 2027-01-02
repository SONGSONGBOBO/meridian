//! Isolate server-pairing secrets from database copies and exports.
use meridian_core::platform::group_sync::SyncSecrets;

pub(super) struct Native;
const UNAVAILABLE: &str = "请解锁系统凭据存储，必要时重新配对服务器";

fn entry(id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new("com.meridian.workbench.group-sync", id).map_err(|_| UNAVAILABLE.into())
}
impl SyncSecrets for Native {
    fn store(&self, name: &str, secret: &[u8]) -> Result<(), String> {
        entry(name)?
            .set_secret(secret)
            .map_err(|_| "系统无法保存同步凭据，配对未完成".into())
    }
    fn read(&self, name: &str) -> Result<Vec<u8>, String> {
        entry(name)?.get_secret().map_err(|_| UNAVAILABLE.into())
    }
    fn delete(&self, name: &str) -> Result<(), String> {
        match entry(name)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err("数据库授权已撤回，系统凭据未能清理".into()),
        }
    }
}
