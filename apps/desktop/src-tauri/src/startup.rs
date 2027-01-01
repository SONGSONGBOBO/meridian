use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

static STARTUP_ACTIVE: AtomicBool = AtomicBool::new(true);
static FAILURE_REPORTED: AtomicBool = AtomicBool::new(false);
#[cfg(windows)]
thread_local! {
    static STARTUP_MAIN_THREAD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(all(windows, feature = "vision-standalone"))]
const DIALOG_TITLE: &str = "Meridian Vision 无法启动";
#[cfg(all(windows, not(feature = "vision-standalone")))]
const DIALOG_TITLE: &str = "Meridian 无法启动";
const MAX_LOG_BYTES: u64 = 64 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FailureKind {
    #[cfg_attr(not(windows), allow(dead_code))]
    LowIntegrity,
    WebView,
    Service,
    Generic,
}

impl FailureKind {
    fn category(self) -> &'static str {
        match self {
            Self::LowIntegrity => "low-integrity",
            Self::WebView => "webview-init",
            Self::Service => "service-start",
            Self::Generic => "startup",
        }
    }
}

pub(super) fn parse_flag(raw: Option<&str>) -> bool {
    matches!(
        raw.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

pub(super) fn env_flag(name: &str) -> bool {
    parse_flag(std::env::var(name).ok().as_deref())
}

#[cfg(any(windows, test))]
pub(super) fn sddl_has_low_integrity(sddl: &str) -> bool {
    let upper = sddl.to_ascii_uppercase();
    for (index, _) in upper.match_indices("S:") {
        let rest = &upper[index + 2..];
        let Some(open) = rest.find('(') else {
            continue;
        };
        if !rest[..open].chars().all(|ch| ch.is_ascii_uppercase()) {
            continue;
        }
        let Some(close) = rest[open + 1..].find(')') else {
            continue;
        };
        let ace = &rest[open + 1..open + 1 + close];
        let mut fields = ace.split(';');
        let label_type = fields.next();
        let last = fields.next_back();
        if label_type == Some("ML") && matches!(last, Some("LW") | Some("S-1-16-4096")) {
            return true;
        }
    }
    false
}

pub(super) fn diagnostic_code(detail: &str) -> Option<String> {
    let lower = detail.to_ascii_lowercase();
    for (index, _) in lower.match_indices("0x") {
        let digits: String = lower[index + 2..]
            .chars()
            .take_while(|ch| ch.is_ascii_hexdigit())
            .take(8)
            .collect();
        if digits.len() >= 4 {
            return Some(format!("0x{}", digits.to_ascii_uppercase()));
        }
    }
    for (index, _) in lower.match_indices("os error ") {
        let digits: String = lower[index + 9..]
            .chars()
            .take_while(|ch| ch.is_ascii_digit())
            .take(6)
            .collect();
        if !digits.is_empty() {
            return Some(format!("WIN32_{digits}"));
        }
    }
    None
}

/// Reduce an internal startup error to a stable stage and code. Raw error
/// strings can contain paths or tokens, so they are never propagated or logged.
pub(super) fn stage_error(stage: &'static str, detail: impl fmt::Display) -> String {
    let raw = detail.to_string();
    let code = diagnostic_code(&raw).unwrap_or_else(|| "UNKNOWN".to_string());
    format!("startup-stage={stage};code={code}")
}

pub(super) fn classify_startup_failure(message: &str) -> FailureKind {
    let lower = message.to_ascii_lowercase();
    if lower.contains("startup-stage=") || lower.contains("setup hook") {
        FailureKind::Service
    } else if lower.contains("webview")
        || lower.contains("wry")
        || lower.contains("runtime error")
        || lower.contains("0x8007")
        || lower.contains("0x8000ffff")
    {
        FailureKind::WebView
    } else {
        FailureKind::Generic
    }
}

fn failure_body(kind: FailureKind, code: &str) -> String {
    match kind {
        FailureKind::LowIntegrity => format!(
            "Meridian 位于低完整性（Low Integrity）目录，Windows 阻止了 WebView2 正常初始化。\n\n\
             请关闭此提示，将可信的 Meridian 发布包重新解压到用户可写的普通文件夹（例如“下载”或“文档”中的新文件夹），再运行其中的 meridian-desktop.exe。\n\n\
             无需管理员权限，也不需要修改权限或关闭安全防护。\n\n诊断代码：{code}"
        ),
        FailureKind::WebView => format!(
            "WebView2 初始化失败，无法创建 Meridian 应用窗口。\n\n\
             请确认系统已安装或可修复 Microsoft Edge WebView2 Runtime，并确认已从可信发布包解压到用户可写的普通文件夹。\n\
             如果重新解压后仍然失败，请保留下方诊断代码以便排查。\n\n诊断代码：WEBVIEW_INIT / {code}"
        ),
        FailureKind::Service => format!(
            "Meridian 的内置服务启动失败。\n\n\
             请确认当前用户对数据目录和共享目录具有读写权限，且数据目录不在共享目录内；也可将可信发布包重新解压到用户可写的普通文件夹后再试。\n\
             无需管理员权限。\n\n诊断代码：SERVICE_START / {code}"
        ),
        FailureKind::Generic => format!(
            "Meridian 启动失败。\n\n\
             请将可信发布包重新解压到用户可写的普通文件夹后重试；无需管理员权限。\n\n诊断代码：STARTUP / {code}"
        ),
    }
}

fn log_path() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    {
        Some(super::development_dir().join("meridian-startup.log"))
    }
    #[cfg(not(debug_assertions))]
    release_log_path()
}

#[cfg(not(debug_assertions))]
fn release_log_path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("MERIDIAN_STARTUP_LOG").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(path));
    }
    #[cfg(windows)]
    {
        #[cfg(feature = "vision-standalone")]
        const APP_DIR: &str = "com.meridian.vision";
        #[cfg(not(feature = "vision-standalone"))]
        const APP_DIR: &str = "com.meridian.workbench";
        std::env::var_os("LOCALAPPDATA")
            .filter(|value| !value.is_empty())
            .map(|base| {
                PathBuf::from(base)
                    .join(APP_DIR)
                    .join("meridian-startup.log")
            })
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn write_minimal_log(line: &str) {
    let Some(path) = log_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if fs::metadata(&path)
        .map(|metadata| metadata.len() >= MAX_LOG_BYTES)
        .unwrap_or(false)
    {
        return;
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{line}");
    }
}

#[cfg(windows)]
fn show_dialog(body: &str) {
    use std::iter;
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

    if env_flag("MERIDIAN_NO_DIALOG") {
        return;
    }
    let title: Vec<u16> = DIALOG_TITLE.encode_utf16().chain(iter::once(0)).collect();
    let message: Vec<u16> = body.encode_utf16().chain(iter::once(0)).collect();
    // SAFETY: both strings are NUL-terminated and stay alive for the modal call.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            message.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[cfg(not(windows))]
fn show_dialog(_body: &str) {}

pub(super) fn report_fatal(kind: FailureKind, code: &str) {
    if FAILURE_REPORTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let category = kind.category();
    let line = format!(
        "meridian-desktop {} startup-failure category={} code={}",
        env!("CARGO_PKG_VERSION"),
        category,
        code
    );
    eprintln!("[meridian-desktop] {line}");
    write_minimal_log(&line);
    show_dialog(&failure_body(kind, code));
}

pub(super) fn report_build_error(error: &impl fmt::Display) {
    let raw = error.to_string();
    let kind = match classify_startup_failure(&raw) {
        FailureKind::Service => FailureKind::Service,
        FailureKind::Generic => FailureKind::WebView,
        other => other,
    };
    let code = diagnostic_code(&raw).unwrap_or_else(|| "UNKNOWN".to_string());
    report_fatal(kind, &code);
}

pub(super) fn mark_startup_complete() {
    STARTUP_ACTIVE.store(false, Ordering::SeqCst);
}

#[cfg(windows)]
fn wide_path(path: &std::path::Path) -> Vec<u16> {
    use std::iter;
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str()
        .encode_wide()
        .chain(iter::once(0))
        .collect()
}

#[cfg(windows)]
fn label_sddl(path: &std::path::Path) -> Option<String> {
    use windows_sys::Win32::Foundation::{LocalFree, ERROR_SUCCESS};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, GetNamedSecurityInfoW,
        SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{LABEL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR};

    let path = wide_path(path);
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    // SAFETY: the path is NUL-terminated, all optional security pointers are null,
    // and a successful call returns a descriptor freed with LocalFree below.
    let error = unsafe {
        GetNamedSecurityInfoW(
            path.as_ptr(),
            SE_FILE_OBJECT,
            LABEL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut descriptor,
        )
    };
    if error != ERROR_SUCCESS {
        return None;
    }

    let mut sddl: *mut u16 = std::ptr::null_mut();
    let mut length = 0u32;
    // SAFETY: descriptor is valid until freed below; conversion allocates a
    // NUL-terminated string returned in sddl.
    let converted = unsafe {
        ConvertSecurityDescriptorToStringSecurityDescriptorW(
            descriptor,
            SDDL_REVISION_1,
            LABEL_SECURITY_INFORMATION,
            &mut sddl,
            &mut length,
        )
    };
    let result = if converted != 0 && !sddl.is_null() {
        let max = length as usize;
        let mut actual = 0usize;
        // SAFETY: conversion reports the allocated string length in UTF-16 units.
        while actual < max {
            let unit = unsafe { *sddl.add(actual) };
            if unit == 0 {
                break;
            }
            actual += 1;
        }
        // SAFETY: sddl points to at least `actual` initialized UTF-16 units.
        Some(String::from_utf16_lossy(unsafe {
            std::slice::from_raw_parts(sddl, actual)
        }))
    } else {
        None
    };
    // SAFETY: both pointers came from Win32 allocation functions.
    unsafe {
        if !sddl.is_null() {
            LocalFree(sddl.cast());
        }
        if !descriptor.is_null() {
            LocalFree(descriptor.cast());
        }
    }
    result
}

#[cfg(windows)]
fn executable_is_low_integrity() -> bool {
    let Ok(path) = std::env::current_exe() else {
        return false;
    };
    label_sddl(&path).is_some_and(|sddl| sddl_has_low_integrity(&sddl))
}

#[cfg(windows)]
fn panic_message(info: &std::panic::PanicHookInfo<'_>) -> String {
    if let Some(message) = info.payload().downcast_ref::<&str>() {
        (*message).to_string()
    } else if let Some(message) = info.payload().downcast_ref::<String>() {
        message.clone()
    } else {
        "unknown panic".to_string()
    }
}

#[cfg(windows)]
pub(super) fn guard_windows_startup() {
    STARTUP_MAIN_THREAD.with(|main| main.set(true));
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let is_main_thread = STARTUP_MAIN_THREAD.with(|main| main.get());
        if STARTUP_ACTIVE.load(Ordering::SeqCst) && is_main_thread {
            let message = panic_message(info);
            let kind = classify_startup_failure(&message);
            let code = diagnostic_code(&message).unwrap_or_else(|| "UNKNOWN".to_string());
            report_fatal(kind, &code);
            std::process::exit(1);
        }
        default_hook(info);
    }));

    if executable_is_low_integrity() {
        report_fatal(FailureKind::LowIntegrity, "LOW_INTEGRITY");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_low_integrity_sddl_with_flags_and_sid_forms() {
        assert!(sddl_has_low_integrity("S:AI(ML;OICI;NW;;;LW)"));
        assert!(sddl_has_low_integrity("S:AI(ML;OICIID;NW;;;LW)"));
        assert!(sddl_has_low_integrity("S:(ML;;NW;;;S-1-16-4096)"));
        assert!(!sddl_has_low_integrity("S:AI(ML;OICI;NW;;;ME)"));
        assert!(!sddl_has_low_integrity("S:AI(ML;OICI;NW;;;HI)"));
        assert!(!sddl_has_low_integrity(""));
    }

    #[test]
    fn stage_errors_keep_only_a_safe_code() {
        let message = stage_error(
            "service",
            "token=secret-value path=C:\\Users\\private 0x800700AA os error 5",
        );
        assert_eq!(message, "startup-stage=service;code=0x800700AA");
        assert!(!message.contains("secret"));
        assert!(!message.contains("Users"));
        assert_eq!(
            stage_error("data", "os error 5 path=C:\\private"),
            "startup-stage=data;code=WIN32_5"
        );
    }

    #[test]
    fn classifies_startup_failures_and_boolean_flags() {
        assert_eq!(
            classify_startup_failure("error encountered during setup hook: startup-stage=service"),
            FailureKind::Service
        );
        assert_eq!(
            classify_startup_failure("runtime error: WebView2 initialization failed"),
            FailureKind::WebView
        );
        assert_eq!(
            classify_startup_failure("HRESULT 0x8000FFFF"),
            FailureKind::WebView
        );
        assert!(parse_flag(Some("TRUE")));
        assert!(parse_flag(Some("1")));
        assert!(!parse_flag(Some("0")));
        assert!(!parse_flag(None));
    }
}
