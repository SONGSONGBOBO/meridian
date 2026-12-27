use std::{
    mem::size_of_val,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::null_mut,
};
use windows_sys::Win32::{
    Foundation::{FILETIME, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT},
    Security::{EqualSid, GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER},
    System::{
        RemoteDesktop::ProcessIdToSessionId,
        Threading::{
            GetCurrentProcess, GetProcessTimes, IsProcessCritical, OpenProcess, OpenProcessToken,
            QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject,
            PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
        },
    },
};

fn open(pid: u32, birth: &str, rights: u32) -> Result<OwnedHandle, String> {
    // SAFETY: request only the necessary rights. The non-null process handle
    // is transferred to OwnedHandle once and kept through the entire action.
    unsafe {
        let raw = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | rights, 0, pid);
        if raw.is_null() {
            return Err("进程已退出或当前账户没有访问权限".into());
        }
        let handle = OwnedHandle::from_raw_handle(raw);
        let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
        if GetProcessTimes(raw, &mut created, &mut exited, &mut kernel, &mut user) == 0 {
            return Err("无法验证进程创建时间".into());
        }
        let actual = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        if actual.to_string() != birth {
            return Err("进程已变化，请重新选择".into());
        }
        Ok(handle)
    }
}

pub(super) fn image_path(pid: u32, birth: &str) -> Result<String, String> {
    let handle = open(pid, birth, 0)?;
    let mut path = vec![0u16; 32768];
    let mut len = path.len() as u32;
    // SAFETY: the image name is written within the provided UTF-16 capacity.
    if unsafe { QueryFullProcessImageNameW(handle.as_raw_handle(), 0, path.as_mut_ptr(), &mut len) }
        == 0
    {
        return Err("无法读取程序路径".into());
    }
    Ok(String::from_utf16_lossy(&path[..len as usize]))
}

fn user(process: HANDLE) -> Result<Box<[usize; 128]>, String> {
    let mut token = null_mut();
    let mut data = Box::new([0usize; 128]);
    let mut len = 0;
    // SAFETY: the fixed aligned allocation fits TOKEN_USER and its SID. The SID
    // points inside this stable allocation; do not copy it out of the Box.
    unsafe {
        if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
            return Err("无法验证进程所属账户".into());
        }
        let token = OwnedHandle::from_raw_handle(token);
        if GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            data.as_mut_ptr().cast(),
            size_of_val(&*data) as u32,
            &mut len,
        ) == 0
        {
            return Err("无法读取进程所属账户".into());
        }
    }
    Ok(data)
}

fn verify(pid: u32, raw: HANDLE) -> Result<(), String> {
    let mut session = 0;
    let mut current = 0;
    let mut critical = 1;
    // SAFETY: all output arguments are writable. Both TOKEN_USER buffers stay
    // live during EqualSid. Refuse whenever Windows cannot confirm eligibility.
    unsafe {
        if pid <= 4
            || pid == std::process::id()
            || ProcessIdToSessionId(pid, &mut session) == 0
            || session == 0
            || ProcessIdToSessionId(std::process::id(), &mut current) == 0
            || current != session
            || IsProcessCritical(raw, &mut critical) == 0
            || critical != 0
        {
            return Err("禁止结束系统关键进程、其他会话或 Meridian 自身".into());
        }
        let a = user(GetCurrentProcess())?;
        let b = user(raw)?;
        if EqualSid(
            (*a.as_ptr().cast::<TOKEN_USER>()).User.Sid,
            (*b.as_ptr().cast::<TOKEN_USER>()).User.Sid,
        ) == 0
        {
            return Err("只能结束当前账户的进程".into());
        }
        if WaitForSingleObject(raw, 0) != WAIT_TIMEOUT {
            return Err("进程已退出或状态不可用".into());
        }
    }
    Ok(())
}

pub struct Termination {
    pub name: String,
    pid: u32,
    handle: OwnedHandle,
}

pub(super) fn open_for_end(pid: u32, birth: &str, name: String) -> Result<Termination, String> {
    let handle = open(pid, birth, PROCESS_TERMINATE | PROCESS_SYNCHRONIZE)?;
    verify(pid, handle.as_raw_handle())?;
    Ok(Termination { pid, handle, name })
}

impl Termination {
    /// Consumes the same verified handle that was held while the user confirmed.
    pub fn execute(self) -> Result<(), String> {
        let raw = self.handle.as_raw_handle();
        verify(self.pid, raw)?;
        // SAFETY: self owns the verified process handle until the wait completes.
        unsafe {
            if TerminateProcess(raw, 1) == 0 {
                return Err("无法结束进程，可能已退出或权限不足".into());
            }
            if WaitForSingleObject(raw, 1500) != WAIT_OBJECT_0 {
                return Err("已请求结束，尚未确认退出，请刷新查看".into());
            }
        }
        Ok(())
    }
}
