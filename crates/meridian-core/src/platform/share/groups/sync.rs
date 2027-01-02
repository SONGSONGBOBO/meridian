//! Minimal local authorization view for desktop-to-desktop sync. It deliberately
//! contains neither the ordinary LAN key nor any device capabilities.
use super::ShareDeviceStore;
use std::path::Path;

#[derive(Clone, PartialEq, Eq)]
pub struct SyncPeer {
    pub group: String,
    pub peer: String,
    pub origin: String,
    /// Set only on the computer that joined the group.
    pub host_origin: Option<String>,
    pub enrollment: String,
}

impl ShareDeviceStore {
    pub fn sync_peer(&self, data_dir: &Path, peer: &str) -> Option<SyncPeer> {
        if self.data_dir != data_dir && self.data_dir.canonicalize().ok()? != data_dir {
            return None;
        }
        let vault = self.vault().ok()?;
        let state = vault.state().ok()?;
        let owned = state.owned.iter().flat_map(|g| {
            g.peers.iter().filter(|p| p.id == peer).map(|p| SyncPeer {
                group: g.id.clone(),
                peer: p.id.clone(),
                origin: p.origin.clone(),
                host_origin: None,
                // The host always allocates fresh peer ids itself.
                enrollment: p.id.clone(),
            })
        });
        let joined = state
            .joined
            .iter()
            .filter(|l| l.id == peer)
            .map(|l| SyncPeer {
                group: l.group_id.clone(),
                peer: l.id.clone(),
                origin: l.origin.clone(),
                host_origin: Some(l.host_origin.clone()),
                enrollment: state.join_epochs.get(peer).unwrap_or(&l.id).clone(),
            });
        // An untrusted enrollment response may claim an existing local id.
        let mut candidates = owned.chain(joined);
        let candidate = candidates.next()?;
        candidates.next().is_none().then_some(candidate)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::platform::share::{
        groups::{Enrollment, Link},
        DeviceAccess,
    };

    fn enroll(store: &ShareDeviceStore, group: &str, name: &str, port: u16) -> Link {
        let invitation = store.invite_server(group, "http://127.0.0.1:1000").unwrap();
        store
            .enroll(Enrollment {
                group_id: group.to_owned(),
                code: invitation.code.rsplit_once('.').unwrap().1.to_owned(),
                name: name.into(),
                origin: format!("http://127.0.0.1:{port}"),
            })
            .unwrap()
    }

    #[test]
    fn delegations_require_the_right_group_peer_and_live_device() {
        let dir = tempfile::tempdir().unwrap();
        let store = ShareDeviceStore::open(dir.path());
        let tv = store.create(Some("TV")).unwrap();
        let group = store
            .save_group(None, "g", "home", vec![tv.id.clone()])
            .unwrap();
        let a = enroll(&store, &group, "a", 1001);
        let b = enroll(&store, &group, "b", 1002);
        let grant = || store.launch_server(&tv.id, &a.id).unwrap().token;
        let valid = |token: &str| store.sync_member(&group, &a.id, token);
        let token = grant();
        assert_eq!(valid(&token).as_deref(), Some(tv.id.as_str()));
        assert_eq!(store.sync_member("wrong", &a.id, &token), None);
        assert_eq!(store.sync_member(&group, &b.id, &token), None);
        assert_eq!(valid(&tv.token), None);
        assert_eq!(valid(&a.key), None);
        store.vault().unwrap().grants.get_mut(&token).unwrap().until = 0;
        assert_eq!(valid(&token), None);
        let token = grant();
        store.rotate_token(&tv.id).unwrap();
        assert_eq!(valid(&token), None);
        let token = grant();
        let shared = tempfile::tempdir().unwrap();
        store
            .save_directory_group(None, "root", vec![shared.path().to_string_lossy().into()])
            .unwrap();
        let id = store.directory_groups().unwrap().remove(0).id;
        store
            .set_device_access(&tv.id, DeviceAccess::Directories { groups: vec![id] })
            .unwrap();
        assert_eq!(valid(&token), None);
        store
            .set_device_access(&tv.id, DeviceAccess::Shared)
            .unwrap();
        let token = grant();
        store
            .save_group(Some(group.clone()), "g", "home", vec![])
            .unwrap();
        assert_eq!(valid(&token), None);
        store
            .save_group(Some(group.clone()), "g", "home", vec![tv.id.clone()])
            .unwrap();
        let token = grant();
        store.revoke(&tv.id).unwrap();
        assert_eq!(valid(&token), None);
    }

    #[test]
    fn enrollment_epoch_is_local_and_survives_only_the_same_membership() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let owner = ShareDeviceStore::open(a.path());
        let joined = ShareDeviceStore::open(b.path());
        let group = owner.save_group(None, "g", "home", vec![]).unwrap();
        let link = enroll(&owner, &group, "a", 1001);
        joined.remember_link(link.clone()).unwrap();
        let epoch = || joined.sync_peer(b.path(), &link.id).unwrap().enrollment;
        let old = epoch();
        assert_eq!(
            ShareDeviceStore::open(b.path())
                .sync_peer(b.path(), &link.id)
                .unwrap()
                .enrollment,
            old
        );
        assert!(joined.sync_peer(a.path(), &link.id).is_none());
        joined.configure_link(&link.id, None).unwrap();
        assert!(joined.sync_peer(b.path(), &link.id).is_none());
        joined.remember_link(link.clone()).unwrap();
        assert_ne!(epoch(), old);
        owner.remember_link(link.clone()).unwrap();
        assert!(owner.sync_peer(a.path(), &link.id).is_none());
    }
}
