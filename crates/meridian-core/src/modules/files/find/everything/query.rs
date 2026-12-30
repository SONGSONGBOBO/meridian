use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, RecvTimeoutError};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use super::availability::{check_available, strip_verbatim_windows};
use super::ffi::{
    ensure_sdk_loaded, everything_error_message, EverythingApi, LoadedSdk, EVERYTHING_ERROR_IPC,
    EVERYTHING_OK,
};

const MAX_RESULTS: usize = 300;
const MAX_PATH_UNITS: usize = 32_768;
const SEARCH_TIMEOUT: Duration = Duration::from_secs(3);

static IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static SDK_SLOT: OnceLock<Mutex<Option<LoadedSdk>>> = OnceLock::new();

pub(super) struct SearchRoot {
    pub(super) display: String,
    pub(super) prefix_lower: String,
}

struct InFlightGuard;

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        IN_FLIGHT.store(false, Ordering::Release);
    }
}

struct ResetGuard<'a>(&'a dyn EverythingApi);

impl Drop for ResetGuard<'_> {
    fn drop(&mut self) {
        self.0.reset();
    }
}

pub(super) fn search(
    root: &Path,
    query: &str,
    limit: usize,
) -> Result<(Vec<PathBuf>, bool), String> {
    let root = normalize_root(root)?;
    let query = query.trim();
    if query.is_empty() {
        return Err("搜索词不能为空".to_string());
    }
    if query.chars().any(char::is_control) {
        return Ok((Vec::new(), false));
    }
    let limit = limit.clamp(1, MAX_RESULTS);
    let dll_path = check_available()?;
    let query = query.to_string();
    run_bounded(SEARCH_TIMEOUT, move || {
        search_with_dll(root, &query, limit, &dll_path)
    })
}

pub(super) fn run_bounded<F>(timeout: Duration, task: F) -> Result<(Vec<PathBuf>, bool), String>
where
    F: FnOnce() -> Result<(Vec<PathBuf>, bool), String> + Send + 'static,
{
    if IN_FLIGHT
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Err("另一个 Everything 搜索正在进行，请稍后重试".to_string());
    }
    let token = InFlightGuard;
    let (sender, receiver) = sync_channel(1);
    let spawned = std::thread::Builder::new()
        .name("meridian-everything".to_string())
        .spawn(move || {
            let result = task();
            drop(token);
            let _ = sender.send(result);
        });
    if let Err(error) = spawned {
        return Err(format!("无法启动 Everything 查询线程：{error}"));
    }
    match receiver.recv_timeout(timeout) {
        Ok(result) => result,
        Err(RecvTimeoutError::Timeout) => {
            Err("Everything 查询超时，SDK 后台调用可能仍在等待响应".to_string())
        }
        Err(RecvTimeoutError::Disconnected) => Err("Everything 查询线程异常退出".to_string()),
    }
}

fn search_with_dll(
    root: SearchRoot,
    query: &str,
    limit: usize,
    dll_path: &Path,
) -> Result<(Vec<PathBuf>, bool), String> {
    let slot = SDK_SLOT.get_or_init(|| Mutex::new(None));
    let mut slot = slot
        .try_lock()
        .map_err(|_| "Everything SDK 正忙，请稍后重试".to_string())?;
    ensure_sdk_loaded(&mut slot, dll_path)?;
    let sdk = slot
        .as_ref()
        .ok_or_else(|| "Everything SDK 尚未加载".to_string())?;
    execute_search(sdk, &root, query, limit)
}

pub(super) fn normalize_root(root: &Path) -> Result<SearchRoot, String> {
    if !root.is_absolute() {
        return Err("Everything 搜索根必须是绝对路径".to_string());
    }
    let raw = root
        .as_os_str()
        .to_str()
        .ok_or_else(|| "Everything 搜索根不是有效的 Unicode 路径".to_string())?;
    let cleaned = strip_verbatim_windows(raw).replace('/', "\\");
    if cleaned.chars().any(|character| {
        matches!(
            character,
            '\0' | '"' | '\r' | '\n' | '*' | '?' | '<' | '>' | '|'
        )
    }) {
        return Err("Everything 搜索根包含 Windows 路径不允许的字符".to_string());
    }
    let mut normalized = PathBuf::new();
    for component in Path::new(&cleaned).components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(part) => normalized.push(part),
        }
    }
    let mut display = normalized
        .as_os_str()
        .to_str()
        .ok_or_else(|| "Everything 搜索根无法转换为 Unicode 路径".to_string())?
        .replace('/', "\\");
    if display.is_empty() || !Path::new(&display).is_absolute() {
        return Err("Everything 搜索根规范化失败".to_string());
    }
    if !display.ends_with('\\') {
        display.push('\\');
    }
    let prefix_lower = display.to_lowercase();
    Ok(SearchRoot {
        display,
        prefix_lower,
    })
}

pub(super) fn build_search_query(root: &SearchRoot, query: &str) -> String {
    format!("path:\"{}\" {}", root.display, literal_term(query))
}

pub(super) fn literal_term(query: &str) -> String {
    let mut output = String::from("nopath:nowildcards:");
    let mut in_quotes = false;
    for character in query.chars() {
        let entity = match character {
            '"' => Some("quot:"),
            '!' => Some("#33:"),
            '#' => Some("#35:"),
            '&' => Some("#38:"),
            '*' => Some("#42:"),
            '/' => Some("#47:"),
            ':' => Some("#58:"),
            '<' => Some("#60:"),
            '>' => Some("#62:"),
            '?' => Some("#63:"),
            '\\' => Some("#92:"),
            '|' => Some("#124:"),
            _ => None,
        };
        if let Some(entity) = entity {
            if in_quotes {
                output.push('"');
                in_quotes = false;
            }
            output.push_str(entity);
        } else {
            if !in_quotes {
                output.push('"');
                in_quotes = true;
            }
            output.push(character);
        }
    }
    if in_quotes {
        output.push('"');
    }
    output
}

pub(super) fn execute_search(
    api: &dyn EverythingApi,
    root: &SearchRoot,
    query: &str,
    limit: usize,
) -> Result<(Vec<PathBuf>, bool), String> {
    let search = build_search_query(root, query);
    let mut wide = search.encode_utf16().collect::<Vec<_>>();
    wide.push(0);

    api.reset();
    let _reset = ResetGuard(api);
    api.set_match_case(false);
    api.set_match_path(false);
    api.set_regex(false);
    api.set_max(limit as u32);
    api.set_search(&wide);

    if !api.is_db_loaded() {
        let code = api.last_error();
        if code == EVERYTHING_ERROR_IPC {
            return Err(everything_error_message(code));
        }
        if code == EVERYTHING_OK {
            return Err("Everything 索引数据库尚未加载完成，请稍后重试".to_string());
        }
        return Err(everything_error_message(code));
    }
    if !api.query(true) {
        return Err(everything_error_message(api.last_error()));
    }

    let raw_count = api.num_results();
    let total = api.tot_results();
    let read_count = raw_count.min(limit as u32);
    let mut seen = std::collections::HashSet::new();
    let mut paths = Vec::new();
    for index in 0..read_count {
        let path = read_result_path(api, index)?;
        if !path_within_root(&path, root) {
            continue;
        }
        let key = path
            .as_os_str()
            .to_string_lossy()
            .replace('/', "\\")
            .to_lowercase();
        if seen.insert(key) {
            paths.push(path);
            if paths.len() >= limit {
                break;
            }
        }
    }
    let truncated = total > paths.len() as u32 || raw_count > read_count;
    Ok((paths, truncated))
}

fn read_result_path(api: &dyn EverythingApi, index: u32) -> Result<PathBuf, String> {
    let needed = api.result_full_path(index, None);
    if needed == 0 {
        let code = api.last_error();
        return Err(if code == EVERYTHING_OK {
            "Everything 返回了空路径".to_string()
        } else {
            everything_error_message(code)
        });
    }
    if needed as usize > MAX_PATH_UNITS {
        return Err("Everything 返回的路径超过安全长度上限".to_string());
    }
    let mut buffer = vec![0u16; needed as usize + 1];
    let copied = api.result_full_path(index, Some(&mut buffer));
    if copied == 0 {
        return Err(everything_error_message(api.last_error()));
    }
    let copied = copied as usize;
    if copied > needed as usize {
        return Err("Everything 返回了不一致的路径长度".to_string());
    }
    let end = buffer[..copied]
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(copied);
    Ok(PathBuf::from(OsString::from_wide(&buffer[..end])))
}

pub(super) fn path_within_root(path: &Path, root: &SearchRoot) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let Some(raw) = path.as_os_str().to_str() else {
        return false;
    };
    if raw.chars().any(char::is_control) {
        return false;
    }
    let normalized = strip_verbatim_windows(raw).replace('/', "\\");
    if !Path::new(&normalized).is_absolute() {
        return false;
    }
    if normalized
        .split('\\')
        .any(|component| component == "." || component == "..")
    {
        return false;
    }
    let lower = normalized.to_lowercase();
    lower.starts_with(&root.prefix_lower) && lower.len() > root.prefix_lower.len()
}
