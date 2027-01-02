//! Normalize delayed FSEvents notifications before the shared debounce queue.
use notify::event::{CreateKind, Event, EventKind, RemoveKind};
use std::{
    collections::BTreeMap,
    fs::{self, Metadata},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

#[derive(Default)]
pub(super) struct RootIdentities(BTreeMap<PathBuf, (u64, u64)>);

impl RootIdentities {
    pub(super) fn record(&mut self, path: &Path, metadata: &Metadata) {
        self.0
            .insert(path.to_owned(), (metadata.dev(), metadata.ino()));
    }

    pub(super) fn classify(&self, mut event: Event) -> Option<Event> {
        if event.need_rescan() || event.paths.is_empty() {
            return Some(event);
        }
        match event.kind {
            EventKind::Create(CreateKind::Folder) => {
                // FSEvents can deliver the creation of a just-configured root
                // after watch() returns. Marking it dirty would suspend every
                // subsequent file update until the user scans again. Only
                // suppress a replay if the *same directory* still exists.
                event.paths.retain(|path| {
                    let Some(id) = self.0.get(path) else {
                        return true;
                    };
                    !fs::symlink_metadata(path)
                        .is_ok_and(|m| m.is_dir() && (m.dev(), m.ino()) == *id)
                });
                if event.paths.is_empty() {
                    return None;
                }
            }
            // notify's FSEvents backend labels symlink changes as Other. The
            // normal per-path inspection checks every component without following
            // symlinks. Unknown events still take the conservative rescan path.
            EventKind::Create(CreateKind::Other) if event.info() == Some("is: symlink") => {
                event.kind = EventKind::Create(CreateKind::Any);
            }
            EventKind::Remove(RemoveKind::Other) if event.info() == Some("is: symlink") => {
                event.kind = EventKind::Remove(RemoveKind::Any);
            }
            _ => {}
        }
        Some(event)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::Flag;

    #[test]
    fn late_create_only_suppresses_the_original_watched_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("videos");
        fs::create_dir(&root).unwrap();
        let mut ids = RootIdentities::default();
        ids.record(&root, &fs::symlink_metadata(&root).unwrap());
        let create = Event::new(EventKind::Create(CreateKind::Folder)).add_path(root.clone());
        assert!(ids.classify(create.clone()).is_none());

        let child = root.join("season");
        let mixed = create.clone().add_path(child.clone());
        assert_eq!(ids.classify(mixed).unwrap().paths, [child]);
        let rescan = create.clone().set_flag(Flag::Rescan);
        assert!(ids.classify(rescan).unwrap().need_rescan());
        let removed = Event::new(EventKind::Remove(RemoveKind::Folder)).add_path(root.clone());
        assert!(ids.classify(removed).is_some());

        let original = tmp.path().join("old");
        fs::rename(&root, &original).unwrap();
        assert!(ids.classify(create.clone()).is_some());
        std::os::unix::fs::symlink(&original, &root).unwrap();
        assert!(ids.classify(create.clone()).is_some());
        fs::remove_file(&root).unwrap();
        fs::create_dir(&root).unwrap();
        assert!(ids.classify(create).is_some());
    }

    #[test]
    fn symlinks_keep_normal_path_checks_and_unknown_changes_still_request_rescan() {
        let ids = RootIdentities::default();
        let file = PathBuf::from("/media/linked.mp4");
        let create = Event::new(EventKind::Create(CreateKind::Other)).add_path(file.clone());
        let link = ids
            .classify(create.clone().set_info("is: symlink"))
            .unwrap();
        assert_eq!(link.kind, EventKind::Create(CreateKind::Any));
        assert_eq!(link.paths.as_slice(), std::slice::from_ref(&file));
        assert_eq!(ids.classify(create.clone()).unwrap().kind, create.kind);
        let remove = Event::new(EventKind::Remove(RemoveKind::Other))
            .add_path(file)
            .set_info("is: symlink");
        assert_eq!(
            ids.classify(remove).unwrap().kind,
            EventKind::Remove(RemoveKind::Any)
        );
    }
}
