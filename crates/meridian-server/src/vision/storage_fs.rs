use super::error::VisionError;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub(super) fn write_json_file<T: Serialize>(
    dir: &Path,
    filename: &str,
    value: &T,
) -> Result<(), VisionError> {
    let bytes = serde_json::to_vec(value)?;
    write_bytes_atomic(dir, filename, &bytes)
}

pub(super) fn write_bytes_atomic(
    dir: &Path,
    filename: &str,
    bytes: &[u8],
) -> Result<(), VisionError> {
    if !simple_file_name(filename) {
        return Err(VisionError::forbidden("文件路径无效"));
    }
    let canonical_dir = checked_existing_dir(dir)?;
    let target = canonical_dir.join(filename);
    if let Ok(metadata) = fs::symlink_metadata(&target) {
        if is_reparse_point(&metadata) || !metadata.is_file() {
            return Err(VisionError::forbidden("目标文件不能是链接或目录"));
        }
    }
    let temp = canonical_dir.join(format!(".{filename}.{}.tmp", Uuid::new_v4().simple()));
    let mut file = open_private_new(&temp)?;
    let result = (|| -> std::io::Result<()> {
        file.write_all(bytes)?;
        file.flush()?;
        file.sync_all()
    })();
    drop(file);
    if let Err(error) = result {
        let _ = fs::remove_file(&temp);
        return Err(error.into());
    }
    if let Err(error) = fs::rename(&temp, &target) {
        let _ = fs::remove_file(&temp);
        return Err(error.into());
    }
    sync_parent_dir(&canonical_dir);
    Ok(())
}

pub(super) fn read_file_checked(
    parent: &Path,
    filename: &str,
    limit: u64,
) -> Result<Vec<u8>, VisionError> {
    if !simple_file_name(filename) {
        return Err(VisionError::forbidden("文件路径无效"));
    }
    let canonical_parent = checked_existing_dir(parent)?;
    let path = canonical_parent.join(filename);
    let metadata = fs::symlink_metadata(&path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            VisionError::not_found("文件不存在")
        } else {
            VisionError::from(error)
        }
    })?;
    if is_reparse_point(&metadata) {
        return Err(VisionError::forbidden("文件不能是链接或重解析点"));
    }
    if !metadata.is_file() {
        return Err(VisionError::internal("文件存储状态异常"));
    }
    if metadata.len() > limit {
        return Err(VisionError::internal("文件大小异常"));
    }
    let canonical = fs::canonicalize(&path)?;
    if canonical.parent() != Some(canonical_parent.as_path()) {
        return Err(VisionError::forbidden("文件路径越界"));
    }
    let file = File::open(&canonical)?;
    let opened = file.metadata()?;
    if !opened.is_file() || opened.len() > limit {
        return Err(VisionError::internal("文件大小异常"));
    }
    let mut bytes = Vec::with_capacity(opened.len() as usize);
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(VisionError::internal("文件大小异常"));
    }
    Ok(bytes)
}

pub(super) fn checked_existing_dir(path: &Path) -> Result<PathBuf, VisionError> {
    let metadata = fs::symlink_metadata(path)?;
    if is_reparse_point(&metadata) {
        return Err(VisionError::forbidden("目录不能是链接或别名目录"));
    }
    if !metadata.is_dir() {
        return Err(VisionError::internal("目录存储状态异常"));
    }
    Ok(fs::canonicalize(path)?)
}

pub(super) fn ensure_child_dir(path: &Path) -> Result<(), VisionError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_reparse_point(&metadata) {
                return Err(VisionError::forbidden("目录不能是链接或别名目录"));
            }
            if !metadata.is_dir() {
                return Err(VisionError::internal("目录存储状态异常"));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            match create_private_dir(path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
            let metadata = fs::symlink_metadata(path)?;
            if is_reparse_point(&metadata) || !metadata.is_dir() {
                return Err(VisionError::forbidden("目录不能是链接或别名目录"));
            }
        }
        Err(error) => return Err(error.into()),
    }
    Ok(())
}

pub(super) fn create_private_dir(path: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        builder.create(path)
    }
    #[cfg(not(unix))]
    {
        fs::create_dir(path)
    }
}

pub(super) fn open_private_new(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

pub(super) fn sync_parent_dir(path: &Path) {
    #[cfg(unix)]
    {
        if let Ok(dir) = File::open(path) {
            let _ = dir.sync_all();
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

pub(super) fn remove_tree_no_follow(path: &Path) -> Result<(), VisionError> {
    let metadata = fs::symlink_metadata(path)?;
    if is_reparse_point(&metadata) {
        if metadata.is_dir() {
            fs::remove_dir(path)?;
        } else {
            fs::remove_file(path)?;
        }
        return Ok(());
    }
    if metadata.is_dir() {
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            remove_tree_no_follow(&entry.path())?;
        }
        fs::remove_dir(path)?;
    } else {
        fs::remove_file(path)?;
    }
    Ok(())
}

pub(super) fn simple_file_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
}

pub(super) fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

pub(super) fn root_identity(root: &Path) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"meridian-vision-root-v1\0");
    hasher.update(root.as_os_str().as_encoded_bytes());
    let digest = hasher.finalize();
    hex_encode(&digest[..16])
}

pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    hex_encode(&digest)
}

pub(super) fn is_hash_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_json_replace_keeps_last_complete_value() {
        let tmp = tempfile::tempdir().unwrap();
        write_json_file(
            tmp.path(),
            "state.json",
            &serde_json::json!({"revision": 1}),
        )
        .unwrap();
        write_json_file(
            tmp.path(),
            "state.json",
            &serde_json::json!({"revision": 2}),
        )
        .unwrap();
        let bytes = read_file_checked(tmp.path(), "state.json", 4096).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value["revision"], 2);
        assert!(fs::read_dir(tmp.path()).unwrap().all(|entry| !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".tmp")));
    }

    #[test]
    fn atomic_replace_refuses_directory_target_without_leaving_temp_files() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir(tmp.path().join("state.json")).unwrap();
        assert!(write_json_file(tmp.path(), "state.json", &serde_json::json!({"x": 1})).is_err());
        assert!(fs::read_dir(tmp.path()).unwrap().all(|entry| !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".tmp")));
    }
}
