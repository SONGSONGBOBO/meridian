use serde::Serialize;
use std::{
    collections::HashMap,
    mem::{size_of, size_of_val},
    ptr::{null, null_mut},
    time::{Duration, Instant},
};
use windows_sys::{
    Wdk::System::SystemInformation::{
        NtQuerySystemInformation, SystemProcessorPerformanceInformation,
    },
    Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        NetworkManagement::{
            IpHelper::{FreeMibTable, GetIfTable2, IF_TYPE_SOFTWARE_LOOPBACK},
            Ndis::IfOperStatusUp,
        },
        Storage::FileSystem::{
            CreateFileW, GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives, FILE_SHARE_READ,
            FILE_SHARE_WRITE, OPEN_EXISTING,
        },
        System::{
            Ioctl::{DISK_PERFORMANCE, IOCTL_DISK_PERFORMANCE},
            SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX},
            Threading::{GetActiveProcessorCount, ALL_PROCESSOR_GROUPS},
            WindowsProgramming::{DRIVE_FIXED, SYSTEM_PROCESSOR_PERFORMANCE_INFORMATION as Core},
            IO::DeviceIoControl,
        },
    },
};

#[derive(Default, Serialize, Clone, Copy, Debug)]
pub struct Rates {
    pub read: u64,
    pub write: u64,
}

impl Rates {
    pub fn delta(last: (u64, u64), now: (u64, u64), seconds: f64) -> Option<Self> {
        if seconds < 0.01 {
            return None;
        }
        Some(Self {
            read: (now.0.checked_sub(last.0)? as f64 / seconds) as u64,
            write: (now.1.checked_sub(last.1)? as f64 / seconds) as u64,
        })
    }
}

#[derive(Clone, Serialize)]
pub struct Drive {
    pub name: String,
    pub total: u64,
    pub free: u64,
    pub rate: Option<Rates>,
    #[serde(skip)]
    bytes: Option<(u64, u64)>,
}

#[derive(Default)]
pub struct Counters {
    cpu: Vec<Core>,
    disk: Vec<Drive>,
    last_space: Option<Instant>,
    net: HashMap<u64, (u64, u64)>,
}

pub fn memory() -> Result<MEMORYSTATUSEX, String> {
    let mut value = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // SAFETY: initialized length and writable destination.
    if unsafe { GlobalMemoryStatusEx(&mut value) } == 0 {
        return Err("无法读取系统内存".into());
    }
    Ok(value)
}

type CpuSample = (Option<f32>, Vec<Option<f32>>, Option<u64>);
impl Counters {
    pub fn cpu(&mut self, continuous: bool) -> Result<CpuSample, String> {
        // SAFETY: this call has no pointer parameters.
        let count = unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) } as usize;
        let mut data = vec![Core::default(); count];
        let mut used = 0;
        let capacity = size_of_val(data.as_slice());
        // SAFETY: data is sized in bytes for exactly count complete records.
        let status = unsafe {
            NtQuerySystemInformation(
                SystemProcessorPerformanceInformation,
                data.as_mut_ptr().cast(),
                capacity as u32,
                &mut used,
            )
        };
        if status < 0 || used == 0 || used as usize > capacity {
            return Err(format!("无法读取 CPU 计数器 ({status:#x})"));
        }
        data.truncate(used as usize / size_of::<Core>());
        let mut total = 0;
        let mut active = 0;
        let mut cores = vec![None; data.len()];
        if continuous && self.cpu.len() == data.len() {
            for (slot, (a, b)) in cores.iter_mut().zip(self.cpu.iter().zip(&data)) {
                // KernelTime includes idle time. Both use 100 ns units, as do process counters.
                let delta = (b.KernelTime - a.KernelTime) + (b.UserTime - a.UserTime);
                if delta <= 0 {
                    continue;
                }
                let busy = (delta - (b.IdleTime - a.IdleTime)).clamp(0, delta);
                *slot = Some(100.0 * busy as f32 / delta as f32);
                total += delta;
                active += busy;
            }
        }
        self.cpu = data;
        Ok((
            if total > 0 {
                Some(100.0 * active as f32 / total as f32)
            } else {
                None
            },
            cores,
            (total > 0).then_some(total as u64),
        ))
    }

    pub fn disks(&mut self, now: Instant, elapsed: Option<f64>) -> Vec<Drive> {
        if self
            .last_space
            .is_none_or(|t| now.duration_since(t) >= Duration::from_secs(20))
            || elapsed.is_none()
        {
            let mut drives = Vec::new();
            // SAFETY: local fixed drive roots are NUL-terminated; all outputs are writable u64s.
            let mask = unsafe { GetLogicalDrives() };
            for index in 0..26 {
                if mask & (1 << index) == 0 {
                    continue;
                }
                let letter = b'A' + index;
                let root = [letter as u16, 58, 92, 0];
                let mut total = 0;
                let mut free = 0;
                if unsafe {
                    GetDriveTypeW(root.as_ptr()) != DRIVE_FIXED
                        || GetDiskFreeSpaceExW(root.as_ptr(), null_mut(), &mut total, &mut free)
                            == 0
                } {
                    continue;
                }
                let name = format!("{}:", letter as char);
                let bytes = self
                    .disk
                    .iter()
                    .find(|d| d.name == name)
                    .and_then(|d| d.bytes);
                drives.push(Drive {
                    name,
                    total,
                    free,
                    rate: None,
                    bytes,
                });
            }
            self.disk = drives;
            self.last_space = Some(now);
        }
        for d in &mut self.disk {
            let current = drive_io(&d.name);
            d.rate = d
                .bytes
                .zip(current)
                .zip(elapsed)
                .and_then(|((last, now), s)| Rates::delta(last, now, s));
            d.bytes = current;
        }
        self.disk.clone()
    }

    pub fn network(&mut self, elapsed: Option<f64>) -> Option<Rates> {
        let mut ptr = null_mut();
        // SAFETY: GetIfTable2 allocates NumEntries contiguous rows. Read only while
        // owned and release the table before returning. No IPs or MACs are collected.
        if unsafe { GetIfTable2(&mut ptr) } != 0 || ptr.is_null() {
            self.net.clear();
            return None;
        }
        let mut current = HashMap::new();
        let mut rate: Option<Rates> = None;
        let rows: &[windows_sys::Win32::NetworkManagement::IpHelper::MIB_IF_ROW2] = unsafe {
            std::slice::from_raw_parts(
                std::ptr::addr_of!((*ptr).Table).cast(),
                (*ptr).NumEntries as usize,
            )
        };
        for row in rows {
            if row.OperStatus != IfOperStatusUp || row.Type == IF_TYPE_SOFTWARE_LOOPBACK {
                continue;
            }
            // SAFETY: NET_LUID.Value is the raw 64-bit representation.
            let id = unsafe { row.InterfaceLuid.Value };
            let bytes = (row.InOctets, row.OutOctets);
            if let Some(delta) = self
                .net
                .get(&id)
                .zip(elapsed)
                .and_then(|(&last, s)| Rates::delta(last, bytes, s))
            {
                let sum = rate.get_or_insert_with(Rates::default);
                sum.read += delta.read;
                sum.write += delta.write;
            }
            current.insert(id, bytes);
        }
        unsafe {
            FreeMibTable(ptr.cast());
        }
        self.net = current;
        rate
    }
}

fn drive_io(name: &str) -> Option<(u64, u64)> {
    let path: Vec<_> = format!(r"\\.\{name}").encode_utf16().chain([0]).collect();
    // SAFETY: use metadata-only access. DeviceIoControl is synchronous, with a
    // correctly sized destination. No volume lock or persistent handle.
    unsafe {
        let h = CreateFileW(
            path.as_ptr(),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            null(),
            OPEN_EXISTING,
            0,
            null_mut(),
        );
        if h == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut io = DISK_PERFORMANCE::default();
        let mut count = 0;
        let len = size_of::<DISK_PERFORMANCE>() as u32;
        let ok = DeviceIoControl(
            h,
            IOCTL_DISK_PERFORMANCE,
            null(),
            0,
            (&mut io as *mut DISK_PERFORMANCE).cast(),
            len,
            &mut count,
            null_mut(),
        );
        CloseHandle(h);
        (ok != 0 && count >= len).then_some((io.BytesRead as u64, io.BytesWritten as u64))
    }
}
