use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use windows_sys::Win32::Foundation::{FreeLibrary, GetLastError, FARPROC, HMODULE};
use windows_sys::Win32::System::LibraryLoader::{
    GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
};

use super::availability::DLL_ENV;

pub(super) const EVERYTHING_OK: u32 = 0;
pub(super) const EVERYTHING_ERROR_MEMORY: u32 = 1;
pub(super) const EVERYTHING_ERROR_IPC: u32 = 2;
const EVERYTHING_ERROR_REGISTERCLASSEX: u32 = 3;
const EVERYTHING_ERROR_CREATEWINDOW: u32 = 4;
const EVERYTHING_ERROR_CREATETHREAD: u32 = 5;
const EVERYTHING_ERROR_INVALIDINDEX: u32 = 6;
const EVERYTHING_ERROR_INVALIDCALL: u32 = 7;

type SetSearchW = unsafe extern "system" fn(*const u16);
type SetBool = unsafe extern "system" fn(i32);
type SetMax = unsafe extern "system" fn(u32);
type QueryW = unsafe extern "system" fn(i32) -> i32;
type GetLastErrorFn = unsafe extern "system" fn() -> u32;
type GetBool = unsafe extern "system" fn() -> i32;
type GetU32 = unsafe extern "system" fn() -> u32;
type GetFullPathW = unsafe extern "system" fn(u32, *mut u16, u32) -> u32;
type ResetFn = unsafe extern "system" fn();

struct RawSdk {
    set_search: SetSearchW,
    set_match_case: SetBool,
    set_match_path: SetBool,
    set_regex: SetBool,
    set_max: SetMax,
    query: QueryW,
    get_last_error: GetLastErrorFn,
    is_db_loaded: GetBool,
    num_results: GetU32,
    tot_results: GetU32,
    result_full_path: GetFullPathW,
    reset: ResetFn,
}

struct ModuleHandle(HMODULE);

impl Drop for ModuleHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                FreeLibrary(self.0);
            }
        }
    }
}

unsafe impl Send for ModuleHandle {}

pub(super) struct LoadedSdk {
    path: PathBuf,
    _module: ModuleHandle,
    api: RawSdk,
}

unsafe impl Send for LoadedSdk {}

pub(super) trait EverythingApi {
    fn set_search(&self, value: &[u16]);
    fn set_match_case(&self, value: bool);
    fn set_match_path(&self, value: bool);
    fn set_regex(&self, value: bool);
    fn set_max(&self, value: u32);
    fn query(&self, wait: bool) -> bool;
    fn last_error(&self) -> u32;
    fn is_db_loaded(&self) -> bool;
    fn num_results(&self) -> u32;
    fn tot_results(&self) -> u32;
    fn result_full_path(&self, index: u32, buffer: Option<&mut [u16]>) -> u32;
    fn reset(&self);
}

impl EverythingApi for LoadedSdk {
    fn set_search(&self, value: &[u16]) {
        unsafe {
            (self.api.set_search)(value.as_ptr());
        }
    }

    fn set_match_case(&self, value: bool) {
        unsafe {
            (self.api.set_match_case)(i32::from(value));
        }
    }

    fn set_match_path(&self, value: bool) {
        unsafe {
            (self.api.set_match_path)(i32::from(value));
        }
    }

    fn set_regex(&self, value: bool) {
        unsafe {
            (self.api.set_regex)(i32::from(value));
        }
    }

    fn set_max(&self, value: u32) {
        unsafe {
            (self.api.set_max)(value);
        }
    }

    fn query(&self, wait: bool) -> bool {
        unsafe { (self.api.query)(i32::from(wait)) != 0 }
    }

    fn last_error(&self) -> u32 {
        unsafe { (self.api.get_last_error)() }
    }

    fn is_db_loaded(&self) -> bool {
        unsafe { (self.api.is_db_loaded)() != 0 }
    }

    fn num_results(&self) -> u32 {
        unsafe { (self.api.num_results)() }
    }

    fn tot_results(&self) -> u32 {
        unsafe { (self.api.tot_results)() }
    }

    fn result_full_path(&self, index: u32, buffer: Option<&mut [u16]>) -> u32 {
        let (pointer, length) = match buffer {
            Some(buffer) => (buffer.as_mut_ptr(), buffer.len() as u32),
            None => (std::ptr::null_mut(), 0),
        };
        unsafe { (self.api.result_full_path)(index, pointer, length) }
    }

    fn reset(&self) {
        unsafe {
            (self.api.reset)();
        }
    }
}

impl LoadedSdk {
    pub(super) fn load(path: &Path) -> Result<Self, String> {
        let mut wide = path.as_os_str().encode_wide().collect::<Vec<_>>();
        wide.push(0);
        let module = unsafe {
            LoadLibraryExW(
                wide.as_ptr(),
                std::ptr::null_mut(),
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        };
        if module.is_null() {
            let code = unsafe { GetLastError() };
            let detail = std::io::Error::from_raw_os_error(code as i32);
            return Err(format!(
                "无法加载 Everything SDK DLL（Windows 错误 {code}: {detail}）"
            ));
        }
        let module = ModuleHandle(module);
        let api = RawSdk {
            set_search: load_symbol(module.0, b"Everything_SetSearchW\0")?,
            set_match_case: load_symbol(module.0, b"Everything_SetMatchCase\0")?,
            set_match_path: load_symbol(module.0, b"Everything_SetMatchPath\0")?,
            set_regex: load_symbol(module.0, b"Everything_SetRegex\0")?,
            set_max: load_symbol(module.0, b"Everything_SetMax\0")?,
            query: load_symbol(module.0, b"Everything_QueryW\0")?,
            get_last_error: load_symbol(module.0, b"Everything_GetLastError\0")?,
            is_db_loaded: load_symbol(module.0, b"Everything_IsDBLoaded\0")?,
            num_results: load_symbol(module.0, b"Everything_GetNumResults\0")?,
            tot_results: load_symbol(module.0, b"Everything_GetTotResults\0")?,
            result_full_path: load_symbol(module.0, b"Everything_GetResultFullPathNameW\0")?,
            reset: load_symbol(module.0, b"Everything_Reset\0")?,
        };
        Ok(Self {
            path: path.to_path_buf(),
            _module: module,
            api,
        })
    }
}

pub(super) fn ensure_sdk_loaded(slot: &mut Option<LoadedSdk>, path: &Path) -> Result<(), String> {
    if let Some(existing) = slot.as_ref() {
        if !same_windows_path(&existing.path, path) {
            return Err(format!(
                "{DLL_ENV} 在进程运行期间发生变化，请重启 Meridian 后再试"
            ));
        }
        return Ok(());
    }
    *slot = Some(LoadedSdk::load(path)?);
    Ok(())
}

fn same_windows_path(left: &Path, right: &Path) -> bool {
    left.as_os_str()
        .to_string_lossy()
        .eq_ignore_ascii_case(&right.as_os_str().to_string_lossy())
}

fn load_symbol<T: Copy>(module: HMODULE, name: &'static [u8]) -> Result<T, String> {
    let raw: FARPROC = unsafe { GetProcAddress(module, name.as_ptr()) };
    let Some(raw) = raw else {
        let symbol = std::str::from_utf8(name)
            .unwrap_or("?")
            .trim_end_matches('\0');
        return Err(format!(
            "Everything DLL 缺少所需的 SDK 1.4 兼容导出符号：{symbol}"
        ));
    };
    if size_of::<T>() != size_of::<FARPROC>() {
        return Err("Everything DLL 导出函数地址宽度异常".to_string());
    }
    let function: T = unsafe { std::mem::transmute_copy(&raw) };
    Ok(function)
}

pub(super) fn everything_error_message(code: u32) -> String {
    match code {
        EVERYTHING_OK => "Everything 返回了空结果或无效路径".to_string(),
        EVERYTHING_ERROR_MEMORY => "Everything SDK 无法分配查询内存".to_string(),
        EVERYTHING_ERROR_IPC => "Everything IPC 不可用，请确认 Everything 正在后台运行".to_string(),
        EVERYTHING_ERROR_REGISTERCLASSEX => "Everything SDK 无法注册查询窗口类".to_string(),
        EVERYTHING_ERROR_CREATEWINDOW => "Everything SDK 无法创建查询窗口".to_string(),
        EVERYTHING_ERROR_CREATETHREAD => "Everything SDK 无法创建查询线程".to_string(),
        EVERYTHING_ERROR_INVALIDINDEX => "Everything 返回了无效的结果索引".to_string(),
        EVERYTHING_ERROR_INVALIDCALL => "Everything SDK 调用顺序无效".to_string(),
        other => format!("Everything SDK 返回未知错误代码 {other}"),
    }
}
