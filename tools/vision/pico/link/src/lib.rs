//! Native local USB channel for Meridian Vision.

use meridian_pico_wire as wire;
use serde::Serialize;
mod action;
pub use action::*;
mod protocol;
use protocol::{is_empty_state, negotiate, state_budget, StateHold, STATE_RENEW_INTERVAL};
use serde_json::{json, Value};
use serialport::{ClearBuffer, SerialPort, SerialPortType};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

#[cfg(windows)]
pub mod pad;
#[cfg(windows)]
pub mod run;
#[cfg(windows)]
pub mod safety;
#[cfg(windows)]
pub mod trial;

type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub port: String,
    pub serial: String,
    pub hid: bool,
}

fn match_device(port: String, vid: u16, pid: u16, serial: Option<String>) -> Option<Device> {
    let sn = serial?.to_ascii_uppercase();
    let id = sn.strip_prefix(wire::SERIAL_PREFIX)?;
    if vid != wire::VID
        || !matches!(pid, wire::INPUT_PID | wire::DIAG_PID)
        || id.len() != 16
        || !id.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    Some(Device {
        port,
        serial: id.into(),
        hid: pid == wire::INPUT_PID,
    })
}

pub fn devices() -> Result<Vec<Device>> {
    let mut out = Vec::new();
    for p in serialport::available_ports().map_err(|_| "无法枚举 USB 串口")? {
        if let SerialPortType::UsbPort(u) = p.port_type {
            if let Some(device) = match_device(p.port_name, u.vid, u.pid, u.serial_number) {
                out.push(device)
            }
        }
    }
    Ok(out)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub device: Device,
    pub firmware: String,
    pub latency_ms: f64,
    pub capabilities: Vec<String>,
    pub limits: Limits,
}

pub struct Link {
    dev: Device,
    port: Box<dyn SerialPort>,
    decoder: wire::Decoder,
    since: Instant,
    session: String,
    nonce: String,
    challenge: String,
    firmware: String,
    last_status: Instant,
    status_seq: u16,
    armed: Option<Instant>,
    last_beat: Instant,
    beat: u16,
    epoch: u64,
    seq: u16,
    limit: u8,
    allowed: Vec<Action>,
    allowed_slots: Vec<u8>,
    limits: Limits,
    v3: bool,
    negotiated: bool,
    run_ms: u64,
    hold: StateHold,
    stopped: bool,
}

struct Response {
    kind: u8,
    seq: u16,
    value: Value,
}
fn millis(t: Instant) -> u64 {
    t.elapsed().as_millis() as u64
}
fn random() -> String {
    Uuid::new_v4().simple().to_string()
}
fn serial_error(_: impl std::fmt::Display) -> String {
    "USB 串口异常，请确认开发板仍连接且没有被占用".into()
}

impl Link {
    // No caller-provided port path. Resolve the device again after acquiring an exclusive handle.
    pub fn open(serial: &str) -> Result<Self> {
        let resolve = || {
            let mut found = devices()?.into_iter().filter(|d| d.serial == serial);
            let d = found
                .next()
                .ok_or("没有找到所选 Meridian Pico，可能已断开或处于 BOOTSEL")?;
            if found.next().is_some() {
                return Err("设备标识重复，已停止连接".to_string());
            }
            Ok(d)
        };
        let dev = resolve()?;
        let mut port = serialport::new(&dev.port, 115200)
            .timeout(Duration::from_millis(12))
            .open()
            .map_err(serial_error)?;
        if resolve()? != dev {
            return Err("串口归属已改变".into());
        }
        port.write_data_terminal_ready(true).map_err(serial_error)?;
        port.clear(ClearBuffer::Input).map_err(serial_error)?;
        let t = Instant::now();
        Ok(Self {
            dev,
            port,
            decoder: wire::Decoder::new(),
            since: t,
            session: String::new(),
            nonce: String::new(),
            challenge: String::new(),
            firmware: String::new(),
            last_status: t,
            status_seq: 0,
            armed: None,
            last_beat: t,
            beat: 0,
            epoch: 0,
            seq: 0,
            limit: 0,
            allowed: vec![],
            allowed_slots: vec![],
            limits: V2_LIMITS,
            v3: false,
            negotiated: false,
            run_ms: wire::RUN_MS,
            hold: StateHold::default(),
            stopped: false,
        })
    }
    fn write(&mut self, kind: u8, seq: u16, data: Value) -> Result<()> {
        let mut packet = wire::Packet::new();
        if !packet.encode(kind, seq, &data) {
            return Err("通信帧超长".into());
        }
        self.port.write_all(packet.bytes()).map_err(serial_error)
    }
    fn read(&mut self) -> Result<Vec<Response>> {
        let mut b = [0; 512];
        let n = match self.port.read(&mut b) {
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::TimedOut => 0,
            Err(e) => return Err(serial_error(e)),
        };
        let mut frames = vec![];
        let now = millis(self.since);
        for &byte in &b[..n] {
            if let Some(f) = self.decoder.push(byte, now) {
                let value: Value =
                    serde_json::from_slice(f.payload).map_err(|_| "设备返回了无效数据")?;
                if value["protocol"] != 1 || value["session"] != self.session {
                    continue;
                }
                if f.kind == wire::STATUS {
                    if value["state"] != "ready" || f.seq <= self.status_seq {
                        return Err("设备已停止或状态序号异常".into());
                    }
                    self.last_status = Instant::now();
                    self.status_seq = f.seq;
                } else {
                    frames.push(Response {
                        kind: f.kind,
                        seq: f.seq,
                        value,
                    })
                }
            }
        }
        Ok(frames)
    }
    fn wait(&mut self, ms: u64, mut guard: impl FnMut() -> Result<()>) -> Result<Response> {
        let start = Instant::now();
        while millis(start) < ms {
            guard()?;
            self.pulse()?;
            let mut msgs = self.read()?;
            if msgs.len() > 1 {
                return Err("意外的多重应答".into());
            }
            if let Some(m) = msgs.pop() {
                guard()?;
                return Ok(m);
            }
        }
        Err("等待开发板应答超时，已停止且不重试".into())
    }
    pub fn hello(&mut self) -> Result<Info> {
        if self.armed.is_some() || self.stopped {
            return Err("本轮已授权或已结束".into());
        }
        self.negotiated = false;
        self.firmware.clear();
        self.challenge.clear();
        self.allowed.clear();
        self.allowed_slots.clear();
        self.hold.clear();
        self.session = random()[..16].into();
        self.nonce = random();
        self.status_seq = 0;
        let t = Instant::now();
        self.write(wire::HELLO,0,json!({"protocol":1,"session":self.session,"nonce":self.nonce,"capabilities":["keyTap","mouseClick"]}))?;
        let m = self.wait(1500, || Ok(()))?;
        if m.kind != wire::WELCOME || m.seq != 0 || m.value["nonce"] != self.nonce {
            return Err("设备握手、版本或能力不匹配".into());
        }
        let negotiated = negotiate(self.dev.hid, &m.value)?;
        let name = m.value["device"].as_str().unwrap_or_default();
        self.firmware = negotiated.firmware;
        self.challenge = name.into();
        self.limits = negotiated.limits;
        self.v3 = negotiated.v3;
        self.negotiated = true;
        self.run_ms = wire::RUN_MS;
        self.last_status = Instant::now();
        Ok(Info {
            device: self.dev.clone(),
            firmware: self.firmware.clone(),
            latency_ms: t.elapsed().as_secs_f64() * 1000.0,
            capabilities: negotiated.capabilities,
            limits: negotiated.limits,
        })
    }
    pub fn arm(
        &mut self,
        actions: &[Action],
        limit: u8,
        guard: impl FnMut() -> Result<()>,
    ) -> Result<()> {
        self.arm_for(actions, limit, wire::RUN_MS, guard)
    }
    pub fn arm_for(
        &mut self,
        actions: &[Action],
        limit: u8,
        duration_ms: u64,
        mut guard: impl FnMut() -> Result<()>,
    ) -> Result<()> {
        if !self.dev.hid {
            return Err("该设备仅可自检，未连接动作固件".into());
        }
        guard()?;
        self.hello()?;
        guard()?;
        let allowed = validate_for(actions, limit, duration_ms, self.limits)?;
        let mut slots = Vec::with_capacity(actions.len());
        for action in actions {
            let code = action.stroke()?.encode().to_string();
            let slot = allowed
                .iter()
                .position(|stroke| stroke.encode().to_string() == code)
                .ok_or("动作模板去重后找不到对应槽位")?;
            slots.push(slot as u8);
        }
        let patterns: Vec<String> = allowed
            .iter()
            .map(|stroke| stroke.encode().to_string())
            .collect();
        let since = Instant::now();
        let epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "系统时间无效")?
            .as_millis() as u64;
        let mut payload = json!({"protocol":1,"session":self.session,"nonce":self.nonce,
            "device":self.challenge,"issuedAt":epoch,"limit":limit,"allowed":[],"patterns":patterns});
        if self.v3 {
            payload["durationMs"] = json!(duration_ms);
        }
        self.write(wire::ARM, 0, payload)?;
        let r = self.wait(200, guard)?;
        if r.kind != wire::ARMED
            || r.seq != 0
            || r.value["issuedAt"] != epoch
            || millis(since) >= 150
        {
            return Err("设备授权超时或被拒绝".into());
        }
        self.armed = Some(since);
        self.epoch = epoch;
        self.last_beat = since;
        self.run_ms = duration_ms;
        self.seq = 0;
        self.allowed = actions.to_vec();
        self.allowed_slots = slots;
        self.limit = limit;
        self.hold.clear();
        Ok(())
    }
    fn pulse(&mut self) -> Result<()> {
        let Some(start) = self.armed else {
            return Ok(());
        };
        let now = Instant::now();
        let elapsed = now.saturating_duration_since(start);
        if elapsed >= Duration::from_millis(self.run_ms)
            || now.saturating_duration_since(self.last_beat) >= Duration::from_millis(180)
            || now.saturating_duration_since(self.last_status) > Duration::from_millis(800)
        {
            return Err("授权到期或设备心跳中断".into());
        }
        if self.v3 && self.hold.held().is_some() {
            let max_hold = Duration::from_millis(self.limits.max_hold_ms);
            self.hold.check_expiry(now, max_hold)?;
            let lease = Duration::from_millis(self.limits.state_lease_ms);
            if let Some((seq, token)) = self.hold.due_renewal(now, lease, STATE_RENEW_INTERVAL)? {
                let issued = self.epoch.saturating_add(elapsed.as_millis() as u64);
                self.write(
                    wire::KEEP_STATE,
                    seq,
                    json!({"protocol":1,"session":self.session,"token":token,"issuedAt":issued}),
                )?;
            }
        }
        if now.saturating_duration_since(self.last_beat) >= Duration::from_millis(55) {
            self.beat = self.beat.wrapping_add(1);
            let issued = self.epoch.saturating_add(elapsed.as_millis() as u64);
            self.write(
                wire::KEEPALIVE,
                self.beat,
                json!({"session":self.session,"protocol":1,"issuedAt":issued}),
            )?;
            self.last_beat = now;
        }
        Ok(())
    }
    fn renew_before_state(&mut self, start: Instant, now: Instant) -> Result<()> {
        if !self.v3 || self.hold.held().is_none() {
            return Ok(());
        }
        self.hold
            .check_expiry(now, Duration::from_millis(self.limits.max_hold_ms))?;
        let lease = Duration::from_millis(self.limits.state_lease_ms);
        if let Some((seq, token)) = self.hold.force_renewal(now, lease, STATE_RENEW_INTERVAL)? {
            let issued = self
                .epoch
                .saturating_add(now.saturating_duration_since(start).as_millis() as u64);
            self.write(
                wire::KEEP_STATE,
                seq,
                json!({"protocol":1,"session":self.session,"token":token,"issuedAt":issued}),
            )?;
        }
        Ok(())
    }
    /// The worker sleeps on its action receiver, not a blocking 12 ms serial read.
    /// The bounded read remains useful when a response really is expected.
    pub(crate) fn service(&mut self) -> Result<u16> {
        if self.port.bytes_to_read().map_err(serial_error)? > 0 {
            return self.poll();
        }
        self.pulse()?;
        if millis(self.last_status) > 850 {
            return Err("状态上报已过期".into());
        }
        Ok(self.status_seq)
    }
    pub fn poll(&mut self) -> Result<u16> {
        self.pulse()?;
        if !self.read()?.is_empty() {
            return Err("收到非预期设备回执".into());
        }
        if millis(self.last_status) > 850 {
            return Err("设备状态上报已中断".into());
        }
        Ok(self.status_seq)
    }
    pub fn send(
        &mut self,
        action: &Action,
        mut guard: impl FnMut() -> Result<()>,
        mut steer: impl FnMut(u8) -> Result<(i8, i8)>,
    ) -> Result<u16> {
        let result = self.send_once(action, &mut guard, &mut steer);
        if result.is_err() {
            self.stop()
        }
        result
    }
    fn send_once(
        &mut self,
        action: &Action,
        guard: &mut impl FnMut() -> Result<()>,
        steer: &mut impl FnMut(u8) -> Result<(i8, i8)>,
    ) -> Result<u16> {
        let start = self.armed.ok_or("未授权")?;
        let stroke = action.stroke()?;
        let is_state = stroke.motion == wire::STATE;
        let index = self
            .allowed
            .iter()
            .position(|a| a == action)
            .ok_or("动作与本轮清单不一致")?;
        let slot = *self.allowed_slots.get(index).ok_or("动作槽位缺失")?;
        action::validate_against_held(self.hold.held(), action)?;
        let now = Instant::now();
        let elapsed = now.saturating_duration_since(start).as_millis() as u64;
        let budget = state_budget(&stroke);
        if self.seq >= u16::from(self.limit)
            || elapsed.saturating_add(budget).saturating_add(100) >= self.run_ms
        {
            return Err("超过本轮次数或时限".into());
        }
        let max_hold = Duration::from_millis(self.limits.max_hold_ms);
        if is_state {
            if !self.v3 {
                return Err("该设备不支持保持状态".into());
            }
            if self.hold.held().is_some() {
                self.hold.check_expiry(now, max_hold)?;
                if !is_empty_state(&stroke) {
                    self.hold
                        .can_run_for(now, Duration::from_millis(120), max_hold)?;
                }
            }
        } else {
            self.hold
                .can_run_for(now, Duration::from_millis(budget), max_hold)?;
        }
        self.pulse()?;
        if is_state {
            self.renew_before_state(start, Instant::now())?;
        }
        self.seq += 1;
        let token = random();
        let issued = self
            .epoch
            .saturating_add(start.elapsed().as_millis() as u64);
        let deadline = issued.saturating_add(if is_state {
            self.limits.state_lease_ms
        } else {
            budget.saturating_add(450)
        });
        let payload = json!({"protocol":1,"session":self.session,"seq":self.seq,"token":token,
            "issuedAt":issued,"notAfter":deadline,"action":{"kind":"stroke","slot":slot}});
        guard()?;
        if is_state {
            self.hold.begin_state_action()?;
        }
        if let Err(error) = self.write(wire::ACTION, self.seq, payload) {
            if is_state {
                self.hold.cancel_pending();
            }
            return Err(error);
        }
        if is_state {
            let wait_ms = self.limits.state_lease_ms.saturating_sub(30).min(420);
            let r = self.wait(wait_ms, &mut *guard)?;
            if r.seq != self.seq
                || r.value["token"] != token
                || self
                    .epoch
                    .saturating_add(start.elapsed().as_millis() as u64)
                    >= deadline
            {
                self.hold.cancel_pending();
                return Err("回执不匹配或已过期，已停止".into());
            }
            if r.kind != wire::ACK || r.value["seq"] != self.seq {
                self.hold.cancel_pending();
                return Err("设备拒绝保持状态".into());
            }
            self.hold.on_state_ack(
                stroke,
                token,
                Instant::now(),
                Duration::from_millis(self.limits.max_hold_ms),
            )?;
            return Ok(self.seq);
        }
        let mut moving = stroke.motion != wire::HERE;
        let mut step = 0;
        let begin = Instant::now();
        loop {
            let r = self.wait((budget + 420).saturating_sub(millis(begin)), &mut *guard)?;
            if r.seq != self.seq
                || r.value["token"] != token
                || self
                    .epoch
                    .saturating_add(start.elapsed().as_millis() as u64)
                    >= deadline
            {
                return Err("回执不匹配或已过期，已停止".into());
            }
            if r.kind == wire::ACK && r.value["seq"] == self.seq && !moving {
                return Ok(self.seq);
            }
            if r.kind != wire::MOVED
                || !moving
                || r.value["step"] != step
                || step >= wire::MAX_MOVE_STEPS
                || millis(begin) >= wire::MAX_MOVE_MS - 50
            {
                return Err("未完成定位或设备拒绝动作".into());
            }
            let (dx, dy) = steer(step)?;
            moving = dx != 0 || dy != 0;
            step += 1;
            guard()?;
            self.pulse()?;
            self.write(
                wire::NUDGE,
                self.seq,
                json!({"protocol":1,"session":self.session,"token":token,
                "issuedAt":self.epoch.saturating_add(start.elapsed().as_millis() as u64),
                "step":step,"dx":dx,"dy":dy}),
            )?;
        }
    }
    pub fn stop(&mut self) {
        if self.stopped {
            return;
        }
        self.stopped = true;
        self.armed = None;
        self.hold.clear();
        self.negotiated = false;
        if !self.firmware.is_empty() {
            let _ = self.write(wire::STOP, 0, json!({"protocol":1,"session":self.session}));
        }
        let _ = self.port.write_data_terminal_ready(false);
    }
    pub fn bootsel(mut self) -> Result<()> {
        if self.armed.is_some() {
            return Err("请先解除授权".into());
        }
        self.hello()?;
        self.stopped = true;
        self.hold.clear();
        // USB may disappear before the Windows control transfer returns. Caller must verify BOOTSEL.
        let _ = self.port.set_baud_rate(1200);
        Ok(())
    }
}
impl Drop for Link {
    fn drop(&mut self) {
        self.stop()
    }
}
