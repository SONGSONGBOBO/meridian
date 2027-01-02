//! Private directory sets. They are never added to the global remote roots.
use super::{id, label, DeviceAccess, ShareDevice, ShareDeviceStore, Topology, Vault};
use crate::modules::files::access::{self, RemoteRoot};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;

#[derive(Clone, Serialize, Deserialize)]
pub struct DirectoryGroup {
    pub id: String,
    pub name: String,
    pub paths: Vec<String>,
}

impl Topology {
    pub(super) fn validate_access(&self, access: &DeviceAccess) -> Result<(), String> {
        if let DeviceAccess::Directories { groups } = access {
            if groups.is_empty()
                || groups.len() > 32
                || groups
                    .iter()
                    .any(|id| !self.directories.iter().any(|g| g.id == *id))
            {
                return Err("请选择至少一个有效目录组".into());
            }
        }
        Ok(())
    }
}

impl ShareDeviceStore {
    pub fn directory_groups(&self) -> Result<Vec<DirectoryGroup>, String> {
        let mut groups = self.vault()?.state()?.directories.clone();
        for group in &mut groups {
            for path in &mut group.paths {
                *path = crate::platform::settings::display_path(Path::new(path));
            }
        }
        Ok(groups)
    }

    pub fn save_directory_group(
        &self,
        key: Option<String>,
        name: &str,
        paths: Vec<String>,
    ) -> Result<(), String> {
        let name = label(name)?;
        if paths.is_empty() || paths.len() > 32 {
            return Err("每组请选择 1 至 32 个目录".into());
        }
        let private = self
            .data_dir
            .canonicalize()
            .map_err(|_| "无法确认应用数据目录")?;
        let mut canonical = Vec::new();
        for path in paths {
            let path = Path::new(path.trim());
            if !path.is_absolute() {
                return Err("请使用目录的绝对路径".into());
            }
            let dir = path
                .canonicalize()
                .map_err(|_| format!("目录不存在或无法访问：{}", path.display()))?;
            if !dir.is_dir()
                || dir.parent().is_none()
                || access::private_transfer(&dir)
                || private.starts_with(&dir)
                || dir.starts_with(&private)
            {
                return Err("不能添加磁盘根目录、应用私有目录、其上级或传输暂存目录".into());
            }
            let path = dir
                .into_os_string()
                .into_string()
                .map_err(|_| "目录名称无法保存")?;
            if canonical.contains(&path) {
                return Err("同一个目录不能重复添加".into());
            }
            canonical.push(path);
        }
        let mut v = self.vault()?;
        let mut next = v.state()?.clone();
        if next
            .directories
            .iter()
            .any(|g| Some(&g.id) != key.as_ref() && g.name.eq_ignore_ascii_case(&name))
        {
            return Err("目录组名称已存在".into());
        }
        if let Some(key) = key {
            let group = next
                .directories
                .iter_mut()
                .find(|g| g.id == key)
                .ok_or("目录组已移除")?;
            group.name = name;
            group.paths = canonical;
        } else {
            if next.directories.len() >= 32 {
                return Err("最多创建 32 个目录组".into());
            }
            next.directories.push(DirectoryGroup {
                id: id(),
                name,
                paths: canonical,
            });
        }
        v.save(self, next)
    }

    pub fn delete_directory_group(&self, key: &str) -> Result<(), String> {
        let mut v = self.vault()?;
        let mut next = v.state()?.clone();
        let index = next
            .directories
            .iter()
            .position(|g| g.id == key)
            .ok_or("目录组已移除")?;
        next.directories.remove(index);
        let mut devices = self.devices.write().map_err(|_| "设备列表不可用")?;
        let mut changed = Vec::new();
        for (index, device) in devices.iter().enumerate() {
            if let DeviceAccess::Directories { groups } = &device.access {
                if groups.iter().any(|id| id == key) {
                    let mut updated = device.clone();
                    // An empty assignment is intentionally still restricted.
                    updated.access = DeviceAccess::Directories {
                        groups: groups.iter().filter(|id| *id != key).cloned().collect(),
                    };
                    changed.push((index, updated));
                }
            }
        }
        self.with_connection(|conn| {
            let tx = conn
                .unchecked_transaction()
                .map_err(|_| "无法更新目录授权")?;
            Vault::persist(&tx, &next)?;
            for (_, device) in &changed {
                super::super::persist_device(&tx, device)?;
            }
            tx.commit().map_err(|_| "无法删除目录组".to_string())
        })?;
        for (index, device) in changed {
            devices[index] = device;
        }
        v.topology = Ok(next);
        Ok(())
    }

    pub fn set_device_access(
        &self,
        device_id: &str,
        access: DeviceAccess,
    ) -> Result<ShareDevice, String> {
        let mut v = self.vault()?;
        if access.restricted() {
            v.state()?.validate_access(&access)?;
        }
        let mut devices = self.devices.write().map_err(|_| "设备列表不可用")?;
        let device = devices
            .iter_mut()
            .find(|d| d.id == device_id)
            .ok_or("设备已移除")?;
        let mut updated = device.clone();
        updated.access = access;
        self.with_connection(|conn| super::super::persist_device(conn, &updated))?;
        v.grants.retain(|_, grant| grant.member != device_id);
        *device = updated.clone();
        Ok(updated)
    }

    pub fn authorized_directories(&self, ids: &[String]) -> Result<Vec<RemoteRoot>, String> {
        let v = self.vault()?;
        let mut roots = Vec::new();
        let mut seen = HashSet::new();
        for group in &v.state()?.directories {
            if !ids.contains(&group.id) {
                continue;
            }
            for path in &group.paths {
                if !seen.insert(path) {
                    continue;
                }
                let dir = Path::new(path);
                roots.push(RemoteRoot {
                    id: format!("dir-{}", crate::platform::db::root_identity(dir)),
                    name: format!("{} · {}", group.name, access::primary_display_name(dir)),
                    path: dir.to_owned(),
                });
            }
        }
        Ok(roots)
    }
}
