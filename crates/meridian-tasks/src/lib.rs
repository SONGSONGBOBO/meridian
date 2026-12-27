//! Pull-based Windows monitor. No permanent worker, timers, database or HTTP routes.
#![cfg(windows)]
mod control;
mod counters;
mod processes;

use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};
use windows_sys::Win32::System::{
    RemoteDesktop::ProcessIdToSessionId, SystemInformation::GetTickCount64,
};

pub use control::Termination;
pub use counters::{Drive, Rates};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub cpu: Option<f32>,
    pub cores: Vec<Option<f32>>,
    pub total_memory: u64,
    pub available_memory: u64,
    pub commit: u64,
    pub commit_limit: u64,
    pub uptime_secs: u64,
    pub disks: Vec<Drive>,
    pub network: Option<Rates>,
    pub processes: Vec<Task>,
    pub own_pid: u32,
    pub sample_micros: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    pub name: String,
    pub pid: u32,
    pub parent: u32,
    // Creation FILETIME exceeds JS's safe integer range. Always carry it as text.
    pub birth: String,
    pub started_at: Option<u64>,
    pub session: u32,
    pub threads: u32,
    pub handles: u32,
    pub memory: u64,
    pub private_bytes: u64,
    pub cpu: Option<f32>,
    pub io: Option<Rates>,
    pub app: bool,
    pub protected: bool,
}

#[derive(Default)]
pub struct Monitor {
    buffer: Vec<u64>,
    previous: HashMap<u32, processes::Previous>,
    system: counters::Counters,
    last: Option<Instant>,
    apps: HashSet<u32>,
    last_apps: Option<Instant>,
}

impl Monitor {
    pub fn sample(&mut self, reset: bool) -> Result<Snapshot, String> {
        let now = Instant::now();
        let previous = self
            .last
            .filter(|at| !reset && now.duration_since(*at) < Duration::from_secs(15));
        let elapsed = previous.map(|t| now.duration_since(t).as_secs_f64());
        let (cpu, cores, ticks) = self.system.cpu(elapsed.is_some())?;
        let memory = counters::memory()?;
        let own_pid = std::process::id();
        let mut session = 0;
        // SAFETY: session is a valid writable u32. Failure disables all end actions.
        unsafe {
            ProcessIdToSessionId(own_pid, &mut session);
        }
        if previous.is_none()
            || self
                .last_apps
                .is_none_or(|t| now.duration_since(t) >= Duration::from_secs(3))
        {
            self.apps = processes::visible_apps();
            self.last_apps = Some(now);
        }
        let processes = processes::snapshot(
            &mut self.buffer,
            &mut self.previous,
            &self.apps,
            session,
            ticks,
            elapsed,
        )?;
        let disks = self.system.disks(now, elapsed);
        let network = self.system.network(elapsed);
        self.last = Some(now);
        Ok(Snapshot {
            cpu,
            cores,
            total_memory: memory.ullTotalPhys,
            available_memory: memory.ullAvailPhys,
            commit: memory
                .ullTotalPageFile
                .saturating_sub(memory.ullAvailPageFile),
            commit_limit: memory.ullTotalPageFile,
            // SAFETY: no arguments or caller-owned resources.
            uptime_secs: unsafe { GetTickCount64() } / 1000,
            disks,
            network,
            processes,
            own_pid,
            sample_micros: now.elapsed().as_micros() as u64,
        })
    }

    fn validate(&self, pid: u32, birth: &str) -> Result<String, String> {
        let record = self.previous.get(&pid).ok_or("进程已退出，请刷新列表")?;
        if record.birth.to_string() != birth {
            return Err("PID 已被复用，请重新选择进程".into());
        }
        if record.protected {
            return Err("该进程属于系统、其他会话或 Meridian，无法结束".into());
        }
        Ok(record.name.clone())
    }

    pub fn prepare_end(&self, pid: u32, birth: &str) -> Result<Termination, String> {
        let name = self.validate(pid, birth)?;
        control::open_for_end(pid, birth, name)
    }

    pub fn image_path(&self, pid: u32, birth: &str) -> Result<String, String> {
        let item = self.previous.get(&pid).ok_or("进程已退出")?;
        if item.birth.to_string() != birth {
            return Err("进程已变化，请刷新列表".into());
        }
        control::image_path(pid, birth)
    }
}

#[cfg(test)]
mod tests;
