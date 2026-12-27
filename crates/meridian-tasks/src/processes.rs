use super::{Rates, Task};
use ntapi::ntexapi::SYSTEM_PROCESS_INFORMATION as Info;
use std::{
    collections::{HashMap, HashSet},
    mem::offset_of,
    slice,
};
use windows_sys::{
    Wdk::System::SystemInformation::{NtQuerySystemInformation, SystemProcessInformation},
    Win32::{
        Foundation::{HWND, LPARAM, STATUS_INFO_LENGTH_MISMATCH},
        UI::WindowsAndMessaging::{
            EnumWindows, GetWindow, GetWindowThreadProcessId, IsWindowVisible, GW_OWNER,
        },
    },
};

pub struct Previous {
    pub birth: i64,
    pub protected: bool,
    pub name: String,
    cpu: u64,
    io: (u64, u64),
}

pub fn visible_apps() -> HashSet<u32> {
    unsafe extern "system" fn collect(hwnd: HWND, context: LPARAM) -> i32 {
        // SAFETY: EnumWindows calls us synchronously on its calling thread.
        unsafe {
            let mut pid = 0;
            if IsWindowVisible(hwnd) != 0
                && GetWindow(hwnd, GW_OWNER).is_null()
                && GetWindowThreadProcessId(hwnd, &mut pid) != 0
                && pid != 0
            {
                (*(context as *mut HashSet<u32>)).insert(pid);
            }
        }
        1
    }
    let mut result = HashSet::new();
    // SAFETY: the set stays live and exclusively borrowed until enumeration returns.
    unsafe {
        EnumWindows(Some(collect), (&mut result as *mut HashSet<u32>) as isize);
    }
    result
}

fn fetch(buffer: &mut Vec<u64>) -> Result<usize, String> {
    if buffer.is_empty() {
        buffer.resize(128 * 1024, 0);
    }
    loop {
        let bytes = std::mem::size_of_val(buffer.as_slice());
        let mut used = 0;
        // SAFETY: pass an aligned allocation with its exact byte capacity, never moved during the call.
        let status = unsafe {
            NtQuerySystemInformation(
                SystemProcessInformation,
                buffer.as_mut_ptr().cast(),
                bytes as u32,
                &mut used,
            )
        };
        if status == STATUS_INFO_LENGTH_MISMATCH {
            let next = (used as usize + 256 * 1024).max(bytes * 2);
            if next > 128 * 1024 * 1024 {
                return Err("进程快照过大".into());
            }
            buffer.resize(next.div_ceil(8), 0);
        } else if status < 0 || used as usize > bytes {
            return Err(format!("无法读取进程列表 ({status:#x})"));
        } else {
            return Ok(used as usize);
        }
    }
}

fn name(info: &Info, buffer: &[u64], used: usize, pid: u32) -> String {
    let ptr = info.ImageName.Buffer as usize;
    let len = info.ImageName.Length as usize;
    let base = buffer.as_ptr() as usize;
    if len > 0
        && len.is_multiple_of(2)
        && ptr.is_multiple_of(2)
        && ptr >= base
        && ptr.saturating_add(len) <= base + used
    {
        // SAFETY: the UTF-16 slice lies entirely inside the live, aligned snapshot.
        let units = unsafe {
            slice::from_raw_parts(
                buffer.as_ptr().cast::<u8>().add(ptr - base).cast::<u16>(),
                len / 2,
            )
        };
        return String::from_utf16_lossy(units);
    }
    match pid {
        0 => "系统空闲进程".into(),
        4 => "System".into(),
        _ => format!("进程 {pid}"),
    }
}

pub fn snapshot(
    buffer: &mut Vec<u64>,
    previous: &mut HashMap<u32, Previous>,
    apps: &HashSet<u32>,
    session: u32,
    ticks: Option<u64>,
    elapsed: Option<f64>,
) -> Result<Vec<Task>, String> {
    let used = fetch(buffer)?;
    let mut offset = 0;
    let mut tasks = Vec::with_capacity(previous.len().max(256));
    let mut next = HashMap::with_capacity(tasks.capacity());
    loop {
        // ntapi includes one trailing thread in the type. A process may have zero
        // threads, so copy just the fixed prefix into a zero-initialized struct.
        let prefix = offset_of!(Info, Threads);
        if offset + prefix > used {
            return Err("进程快照长度异常".into());
        }
        // SAFETY: Info is a C record of integer, union and raw pointer fields.
        // The checked prefix is initialized, and we never inspect its thread tail.
        let info = unsafe {
            let mut item = std::mem::MaybeUninit::<Info>::zeroed();
            std::ptr::copy_nonoverlapping(
                buffer.as_ptr().cast::<u8>().add(offset),
                item.as_mut_ptr().cast(),
                prefix,
            );
            item.assume_init()
        };
        let pid = info.UniqueProcessId as usize as u32;
        // SAFETY: Windows fills each LARGE_INTEGER with a signed 64-bit count.
        let (birth, cpu, io) = unsafe {
            (
                *info.CreateTime.QuadPart(),
                (*info.UserTime.QuadPart() + *info.KernelTime.QuadPart()).max(0) as u64,
                (
                    (*info.ReadTransferCount.QuadPart()).max(0) as u64,
                    (*info.WriteTransferCount.QuadPart()).max(0) as u64,
                ),
            )
        };
        let last = previous.get(&pid).filter(|p| p.birth == birth);
        let percent = last.zip(ticks).filter(|_| pid != 0).map(|(p, all)| {
            (cpu.saturating_sub(p.cpu) as f64 * 100.0 / all as f64).min(100.0) as f32
        });
        let io_rate = last
            .zip(elapsed)
            .and_then(|(p, time)| Rates::delta(p.io, io, time));
        let name = name(&info, buffer, used, pid);
        let protected = pid <= 4
            || pid == std::process::id()
            || session == 0
            || info.SessionId != session
            || birth <= 0;
        tasks.push(Task {
            name: name.clone(),
            pid,
            parent: info.InheritedFromUniqueProcessId as usize as u32,
            birth: birth.to_string(),
            started_at: ((birth / 10000) - 11644473600000).try_into().ok(),
            session: info.SessionId,
            threads: info.NumberOfThreads,
            handles: info.HandleCount,
            memory: info.WorkingSetSize as u64,
            private_bytes: info.PrivatePageCount as u64,
            cpu: percent,
            io: io_rate,
            app: apps.contains(&pid),
            protected,
        });
        next.insert(
            pid,
            Previous {
                birth,
                protected,
                name,
                cpu,
                io,
            },
        );
        let advance = info.NextEntryOffset as usize;
        if advance == 0 {
            break;
        }
        if advance < prefix || advance > used - offset {
            return Err("进程快照偏移异常".into());
        }
        offset += advance;
    }
    *previous = next;
    Ok(tasks)
}
