//! Each rolling window has a locked ownership marker. TempDir covers ordinary
//! shutdown. On restart only a positively identified, unlocked window is removed.
//! Recordings live in a separate directory and never enter this code path.
use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
};

const MARKER: &str = ".meridian-live-window";
const MAGIC: &[u8] = b"Meridian rolling HLS cache v1\n";

pub(super) struct Window {
    // Fields drop in declaration order. Release the file before TempDir.
    _owner: File,
    temp: tempfile::TempDir,
}
impl Window {
    pub fn create(root: &Path) -> std::io::Result<Self> {
        fs::create_dir_all(root)?;
        if !plain(root, true) {
            return Err(std::io::Error::other("直播缓存目录不应为链接"));
        }
        let temp = tempfile::Builder::new()
            .prefix("stream-")
            .tempdir_in(root)?;
        let mut owner = OpenOptions::new()
            .create_new(true)
            .write(true)
            .read(true)
            .open(temp.path().join(MARKER))?;
        owner.try_lock()?;
        owner.write_all(MAGIC)?;
        Ok(Self {
            _owner: owner,
            temp,
        })
    }
    pub fn path(&self) -> &Path {
        self.temp.path()
    }
}
fn plain(path: &Path, dir: bool) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    if dir {
        meta.is_dir()
    } else {
        meta.is_file()
    }
}
fn output(name: &str) -> bool {
    let raw = name.strip_suffix(".tmp").unwrap_or(name);
    matches!(raw, "index.m3u8" | "init.mp4") || super::engine::segment(raw)
}
fn remove_interrupted(path: &Path) -> std::io::Result<()> {
    let marker = path.join(MARKER);
    if !plain(path, true) || !plain(&marker, false) {
        return Ok(());
    }
    let mut lock = OpenOptions::new().write(true).read(true).open(&marker)?;
    if lock.try_lock().is_err() {
        return Ok(());
    }
    let mut contents = Vec::new();
    (&mut lock)
        .take(MAGIC.len() as u64 + 1)
        .read_to_end(&mut contents)?;
    if contents != MAGIC {
        return Ok(());
    }
    let mut files = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let name = entry.file_name();
        if name == MARKER {
            continue;
        }
        if !name.to_str().is_some_and(output)
            || !plain(&entry.path(), false)
            || files.len() > 12_000
        {
            return Ok(());
        }
        files.push(entry.path())
    }
    for file in files {
        fs::remove_file(file)?;
    }
    drop(lock);
    fs::remove_file(marker)?;
    fs::remove_dir(path)
}

pub(super) fn reclaim(root: PathBuf) {
    if !plain(&root, true) {
        return;
    }
    let Ok(entries) = fs::read_dir(&root) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let ok = name
            .to_str()
            .and_then(|v| v.strip_prefix("stream-"))
            .is_some_and(|n| {
                (6..=32).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_alphanumeric())
            });
        if ok {
            let _ = remove_interrupted(&entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reap_only_our_inactive_scratch_data() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_owned();
        let active = Window::create(&root).unwrap();
        fs::write(active.path().join("init.mp4"), b"live").unwrap();
        let stale = root.join("stream-ABC123");
        let unknown = root.join("stream-ABC456");
        let wrong = root.join("stream-ABC789");
        for path in [&stale, &unknown, &wrong] {
            fs::create_dir(path).unwrap();
            fs::write(path.join(MARKER), MAGIC).unwrap();
            fs::write(path.join("index.m3u8.tmp"), b"sample").unwrap();
            fs::write(path.join("part00000001.m4s"), b"sample").unwrap();
        }
        fs::write(unknown.join("user.mp4"), b"keep").unwrap();
        fs::write(wrong.join(MARKER), b"no").unwrap();
        reclaim(root);
        assert!(!stale.exists());
        assert!(active.path().join("init.mp4").exists());
        assert!(unknown.join("user.mp4").exists() && unknown.join("index.m3u8.tmp").exists());
        assert!(wrong.join("part00000001.m4s").exists());
    }
}
