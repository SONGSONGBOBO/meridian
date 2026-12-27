use super::*;
use std::{
    os::windows::process::CommandExt,
    process::{Child, Command, Stdio},
    thread::sleep,
};

#[test]
fn live_snapshot_and_reset() {
    let mut m = Monitor::default();
    let a = m.sample(false).unwrap();
    assert!(a.cpu.is_none() && a.total_memory > 0 && !a.cores.is_empty());
    assert!(a
        .processes
        .iter()
        .all(|p| p.cpu.is_none() && p.io.is_none()));
    let me = a.processes.iter().find(|p| p.pid == a.own_pid).unwrap();
    assert!(me.protected && m.prepare_end(me.pid, &me.birth).is_err());
    assert!(m.image_path(me.pid, &me.birth).unwrap().ends_with(".exe"));
    assert!(m.prepare_end(4, "0").is_err());
    sleep(Duration::from_millis(150));
    let b = m.sample(false).unwrap();
    assert!((0.0..=100.0).contains(&b.cpu.unwrap()));
    assert!(b
        .processes
        .iter()
        .any(|p| p.pid == a.own_pid && p.cpu.is_some()));
    let c = m.sample(true).unwrap();
    assert!(c.cpu.is_none() && c.network.is_none() && c.disks.iter().all(|d| d.rate.is_none()));
}

#[test]
fn reset_counters_cannot_spike() {
    assert!(Rates::delta((12, 30), (100, 1), 0.1).is_none());
    assert!(Rates::delta((0, 0), (1, 1), 0.0).is_none());
    let rate = Rates::delta((12, 3), (32, 6), 0.5).unwrap();
    assert_eq!((rate.read, rate.write), (40, 6));
}

struct Disposable(Child);
impl Drop for Disposable {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn only_terminates_verified_disposable_child() {
    let mut child = Disposable(
        Command::new(
            std::path::PathBuf::from(std::env::var_os("SystemRoot").unwrap())
                .join("System32/ping.exe"),
        )
        .args(["-n", "60", "127.0.0.1"])
        .creation_flags(0x08000000)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap(),
    );
    let pid = child.0.id();
    let mut m = Monitor::default();
    let s = m.sample(true).unwrap();
    let record = s.processes.iter().find(|p| p.pid == pid).unwrap();
    assert!(m.prepare_end(pid, "1").is_err());
    assert!(control::open_for_end(pid, "1", String::new()).is_err());
    assert!(child.0.try_wait().unwrap().is_none());
    if record.session == 0 {
        assert!(m.prepare_end(pid, &record.birth).is_err());
        return;
    }
    let request = m.prepare_end(pid, &record.birth).unwrap();
    assert!(child.0.try_wait().unwrap().is_none());
    drop(request);
    assert!(child.0.try_wait().unwrap().is_none());
    m.prepare_end(pid, &record.birth)
        .unwrap()
        .execute()
        .unwrap();
    assert_eq!(child.0.wait().unwrap().code(), Some(1));
    assert!(m.prepare_end(pid, &record.birth).is_err());
}

#[test]
#[ignore = "interactive release benchmark"]
fn profile() {
    let mut m = Monitor::default();
    let mut times = Vec::new();
    let mut json = Vec::new();
    let mut memory = Vec::new();
    for i in 0..65 {
        let start = Instant::now();
        let s = m.sample(false).unwrap();
        let buf = serde_json::to_vec(&s).unwrap();
        let micros = start.elapsed().as_micros();
        memory.push(
            s.processes
                .iter()
                .find(|p| p.pid == s.own_pid)
                .unwrap()
                .memory
                / 1024,
        );
        if i >= 5 {
            times.push(s.sample_micros);
            json.push(micros);
        }
        if i == 64 {
            println!("processes={} logical={} volumes={} with_io={} net={} json_bytes={} buffer_capacity={}",
            s.processes.len(),s.cores.len(),s.disks.len(),s.disks.iter().filter(|d|d.rate.is_some()).count(),s.network.is_some(),buf.len(),m.buffer.capacity()*8);
        }
        sleep(Duration::from_millis(100));
    }
    times.sort();
    json.sort();
    println!("60 samples in microseconds p50/p95: sampler {}/{} incl_json {}/{} test process working set KiB warm={} end={} peak={}",
        times[29],times[56],json[29],json[56],memory[4],memory[64],memory.iter().max().unwrap());
}

#[test]
#[ignore = "diagnose individual sampler costs"]
fn stages() {
    let mut m = Monitor::default();
    m.sample(true).unwrap();
    let mut total = [0; 5];
    for _ in 0..25 {
        let start = Instant::now();
        m.system.cpu(true).unwrap();
        counters::memory().unwrap();
        let cpu = Instant::now();
        let apps = processes::visible_apps();
        let visible = Instant::now();
        let _ = processes::snapshot(
            &mut m.buffer,
            &mut m.previous,
            &apps,
            1,
            Some(10),
            Some(1.0),
        )
        .unwrap();
        let proc = Instant::now();
        m.system.disks(start, Some(1.0));
        let disk = Instant::now();
        m.system.network(Some(1.0));
        let net = Instant::now();
        for (t, delta) in total.iter_mut().zip([
            cpu - start,
            visible - cpu,
            proc - visible,
            disk - proc,
            net - disk,
        ]) {
            *t += delta.as_micros();
        }
    }
    println!(
        "mean µs [CPU + memory, windows, processes, disk, network] {:?}",
        total.map(|v| v / 25)
    );
}
