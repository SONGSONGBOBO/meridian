//! Bounded staging and a single publication point for uploads and text saves.
use super::manage::MAX_TEXT_EDIT_BYTES;
use crate::error::CoreError;
use sha2::{Digest, Sha256};
use std::{io::Read, path::Path};
use tempfile::TempPath;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt, BufWriter};

#[cfg(windows)]
pub(super) fn rename_new(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    let wide = |p: &Path| {
        p.as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>()
    };
    let (from, to) = (wide(from), wide(to));
    // SAFETY: both paths are owned, NUL-terminated and valid for this call.
    if unsafe {
        windows_sys::Win32::Storage::FileSystem::MoveFileExW(from.as_ptr(), to.as_ptr(), 0)
    } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(super) fn rename_new(from: &Path, to: &Path) -> std::io::Result<()> {
    use rustix::fs::{renameat_with, RenameFlags, CWD};
    Ok(renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE)?)
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
pub(super) fn rename_new(_from: &Path, _to: &Path) -> std::io::Result<()> {
    Err(std::io::ErrorKind::Unsupported.into())
}

pub(super) fn version(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub(super) async fn stage(
    target: &Path,
    input: impl AsyncRead + Unpin,
    limit: usize,
) -> Result<(TempPath, u64), CoreError> {
    let parent = target
        .parent()
        .ok_or_else(|| CoreError::bad_request("目标路径无效"))?
        .to_owned();
    let temp = tokio::task::spawn_blocking(move || {
        tempfile::Builder::new()
            .prefix(".meridian-upload-")
            .tempfile_in(parent)
    })
    .await
    .map_err(std::io::Error::other)??;
    let (handle, path) = temp.into_parts();
    // Drop the writer before the TempPath guard on cancellation (also on Windows).
    let mut out = BufWriter::with_capacity(128 * 1024, tokio::fs::File::from_std(handle));
    let mut input = input.take(limit as u64 + 1);
    let copied = tokio::io::copy(&mut input, &mut out).await?;
    if copied > limit as u64 {
        return Err(CoreError::bad_request(format!(
            "文件超过 {} MiB 上限",
            limit / 1024 / 1024
        )));
    }
    out.flush().await?;
    out.get_ref().sync_all().await?;
    drop(out);
    Ok((path, copied))
}

pub(super) fn publish(
    temp: TempPath,
    target: &Path,
    overwrite: bool,
    expected: Option<&str>,
) -> Result<std::fs::Metadata, CoreError> {
    let previous = match std::fs::symlink_metadata(target) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(CoreError::forbidden("不支持覆盖符号链接"))
        }
        Ok(meta) if !meta.is_file() || !overwrite => {
            return Err(CoreError::conflict("同名文件或目录已存在"))
        }
        Ok(meta) => Some(meta),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    if let Some(wanted) = expected {
        let conflict = || CoreError::conflict("原文件已变更或删除，请另存副本或重新打开文件");
        if previous
            .as_ref()
            .is_none_or(|m| m.len() > MAX_TEXT_EDIT_BYTES as u64)
        {
            return Err(conflict());
        }
        let mut original = Vec::new();
        std::fs::File::open(target)?
            .take(MAX_TEXT_EDIT_BYTES as u64 + 1)
            .read_to_end(&mut original)?;
        if version(&original) != wanted {
            return Err(conflict());
        }
    }
    if let Some(meta) = previous {
        if meta.permissions().readonly() {
            return Err(CoreError::forbidden("文件为只读"));
        }
        std::fs::set_permissions(&temp, meta.permissions())?;
    }
    let metadata = std::fs::metadata(&temp)?;
    // No unlink-before-rename gap. persist_noclobber protects against other processes too.
    let result = if overwrite {
        temp.persist(target)
    } else {
        temp.persist_noclobber(target)
    };
    result.map_err(|e| {
        if e.error.kind() == std::io::ErrorKind::AlreadyExists {
            CoreError::conflict("同名文件已存在")
        } else {
            CoreError::Io(e.error)
        }
    })?;
    Ok(metadata)
}
