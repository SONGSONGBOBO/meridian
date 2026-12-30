use std::ffi::OsString;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};

pub(super) const DLL_ENV: &str = "MERIDIAN_EVERYTHING_DLL";
const AVAILABILITY_TTL: Duration = Duration::from_millis(750);
const MAX_PE_OFFSET: u64 = 1_048_576;

struct CachedAvailability {
    key: Option<OsString>,
    checked_at: Option<Instant>,
    result: Result<PathBuf, String>,
}

static AVAILABILITY_CACHE: OnceLock<Mutex<CachedAvailability>> = OnceLock::new();

struct SnapshotHandle(HANDLE);

impl Drop for SnapshotHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

pub(super) fn check_available() -> Result<PathBuf, String> {
    let key = std::env::var_os(DLL_ENV);
    let now = Instant::now();
    let cache = AVAILABILITY_CACHE.get_or_init(|| {
        Mutex::new(CachedAvailability {
            key: None,
            checked_at: None,
            result: Err(String::new()),
        })
    });
    {
        let guard = cache.lock().unwrap_or_else(|error| error.into_inner());
        if guard.key == key
            && guard.checked_at.is_some_and(|checked_at| {
                now.saturating_duration_since(checked_at) < AVAILABILITY_TTL
            })
        {
            return guard.result.clone();
        }
    }

    let result = check_available_uncached(key.clone());
    let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
    guard.key = key;
    guard.checked_at = Some(now);
    guard.result = result.clone();
    result
}

fn check_available_uncached(raw: Option<OsString>) -> Result<PathBuf, String> {
    let path = configured_dll_path(raw)?;
    let metadata = std::fs::metadata(&path)
        .map_err(|error| format!("无法访问 {DLL_ENV} 指向的 Everything DLL：{error}"))?;
    if !metadata.is_file() {
        return Err(format!("{DLL_ENV} 指向的不是文件"));
    }
    validate_pe_architecture(&path)?;
    if !everything_process_running()? {
        return Err("未检测到运行中的 Everything 后台进程（Everything.exe）".to_string());
    }
    Ok(path)
}

pub(super) fn configured_dll_path(raw: Option<OsString>) -> Result<PathBuf, String> {
    let raw = raw.ok_or_else(|| format!("未设置 {DLL_ENV}，无法使用 Everything 加速"))?;
    if raw.is_empty() {
        return Err(format!("{DLL_ENV} 为空，无法使用 Everything 加速"));
    }
    if raw.encode_wide().any(|unit| unit == 0) {
        return Err(format!("{DLL_ENV} 包含无效的 NUL 字符"));
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(format!("{DLL_ENV} 必须是本机绝对路径"));
    }
    let local_disk = matches!(
        path.components().next(),
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_))
    );
    let verbatim_disk = matches!(
        path.components().next(),
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::VerbatimDisk(_))
    );
    let path = if local_disk {
        path
    } else if verbatim_disk {
        let raw = path
            .as_os_str()
            .to_str()
            .ok_or_else(|| format!("{DLL_ENV} 不是有效的 Unicode 本地路径"))?;
        PathBuf::from(strip_verbatim_windows(raw))
    } else {
        return Err(format!(
            "{DLL_ENV} 仅允许本地磁盘绝对路径，禁止 UNC、网络共享或设备路径"
        ));
    };
    let is_dll = path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("dll"));
    if !is_dll {
        return Err(format!("{DLL_ENV} 必须指向 .dll 文件"));
    }
    Ok(path)
}

pub(super) fn strip_verbatim_windows(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.to_string()
    }
}

fn validate_pe_architecture(path: &Path) -> Result<(), String> {
    let mut file =
        File::open(path).map_err(|error| format!("无法读取 Everything DLL 的 PE 头：{error}"))?;
    validate_pe_architecture_reader(&mut file)
}

pub(super) fn validate_pe_architecture_reader<R: Read + Seek>(
    reader: &mut R,
) -> Result<(), String> {
    let mut dos = [0u8; 64];
    read_at(reader, 0, &mut dos)?;
    if u16::from_le_bytes([dos[0], dos[1]]) != 0x5a4d {
        return Err("Everything DLL 不是有效的 PE 文件（缺少 MZ 头）".to_string());
    }
    let pe_offset = u64::from(u32::from_le_bytes([
        dos[0x3c], dos[0x3d], dos[0x3e], dos[0x3f],
    ]));
    if !(64..=MAX_PE_OFFSET).contains(&pe_offset) {
        return Err("Everything DLL 的 PE 头偏移无效".to_string());
    }
    let mut nt = [0u8; 26];
    read_at(reader, pe_offset, &mut nt)?;
    if &nt[..4] != b"PE\0\0" {
        return Err("Everything DLL 不是有效的 PE 文件（缺少 PE 签名）".to_string());
    }
    let machine = u16::from_le_bytes([nt[4], nt[5]]);
    let optional_magic = u16::from_le_bytes([nt[24], nt[25]]);
    let (expected_machine, expected_magic, expected_name) = current_machine()?;
    if machine != expected_machine {
        return Err(format!(
            "Everything DLL 位数不匹配：当前 Meridian 为 {expected_name}，DLL 为 {}，请提供对应的官方 SDK DLL",
            machine_name(machine)
        ));
    }
    if optional_magic != expected_magic {
        return Err("Everything DLL 的 PE 可选头类型与当前进程位数不匹配".to_string());
    }
    Ok(())
}

fn read_at<R: Read + Seek>(reader: &mut R, offset: u64, buffer: &mut [u8]) -> Result<(), String> {
    reader
        .seek(SeekFrom::Start(offset))
        .map_err(|error| format!("无法读取 Everything DLL 头：{error}"))?;
    reader
        .read_exact(buffer)
        .map_err(|_| "Everything DLL 头不完整或不是有效 PE 文件".to_string())
}

pub(super) fn current_machine() -> Result<(u16, u16, &'static str), String> {
    #[cfg(target_arch = "x86_64")]
    {
        Ok((0x8664, 0x20b, "x64"))
    }
    #[cfg(target_arch = "x86")]
    {
        Ok((0x014c, 0x10b, "x86"))
    }
    #[cfg(target_arch = "aarch64")]
    {
        Ok((0xaa64, 0x20b, "ARM64"))
    }
    #[cfg(not(any(target_arch = "x86_64", target_arch = "x86", target_arch = "aarch64")))]
    {
        Err("当前 Windows 进程架构不受 Everything 适配器支持".to_string())
    }
}

fn machine_name(machine: u16) -> &'static str {
    match machine {
        0x014c => "x86",
        0x8664 => "x64",
        0xaa64 => "ARM64",
        0x01c0 | 0x01c4 => "ARM",
        _ => "未知架构",
    }
}

fn everything_process_running() -> Result<bool, String> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(format!(
            "无法创建 Windows 进程快照（错误 {}）",
            unsafe { GetLastError() }
        ));
    }
    let _snapshot = SnapshotHandle(snapshot);
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut found = unsafe { Process32FirstW(snapshot, &mut entry) != 0 };
    while found {
        if is_everything_process_name(&entry.szExeFile) {
            return Ok(true);
        }
        found = unsafe { Process32NextW(snapshot, &mut entry) != 0 };
    }
    Ok(false)
}

pub(super) fn is_everything_process_name(wide_name: &[u16]) -> bool {
    let end = wide_name
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(wide_name.len());
    let name = String::from_utf16_lossy(&wide_name[..end]);
    ["everything.exe", "everything64.exe", "everything32.exe"]
        .iter()
        .any(|candidate| name.eq_ignore_ascii_case(candidate))
}
