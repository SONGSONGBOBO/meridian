//! Allocation-free MRV1 endpoint. No grant survives a bad command, disconnect or lease expiry.
use crate::*;
use core::{fmt::Write, str};
use heapless::{String, Vec};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Hello<'a> {
    protocol: u8,
    session: &'a str,
    nonce: &'a str,
    #[serde(borrow)]
    capabilities: Vec<&'a str, 3>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Limits {
    max_actions: u8,
    max_run_ms: u32,
    max_hold_ms: u32,
    max_patterns: u8,
    state_lease_ms: u16,
}
#[derive(Serialize)]
struct Welcome<'a> {
    protocol: u8,
    session: &'a str,
    nonce: &'a str,
    device: &'a str,
    firmware: &'a str,
    capabilities: &'a [&'a str],
    #[serde(skip_serializing_if = "Option::is_none")]
    limits: Option<Limits>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Grant<'a> {
    protocol: u8,
    session: &'a str,
    nonce: &'a str,
    device: &'a str,
    issued_at: u64,
    limit: u8,
    allowed: Vec<u16, MAX_ALLOWED>,
    #[serde(default)]
    patterns: Vec<Pattern, MAX_STROKES>,
    #[serde(default)]
    duration_ms: Option<u64>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Nudge<'a> {
    protocol: u8,
    session: &'a str,
    token: &'a str,
    step: u8,
    dx: i8,
    dy: i8,
    issued_at: u64,
}
#[derive(Serialize)]
struct Moved<'a> {
    protocol: u8,
    session: &'a str,
    token: &'a str,
    step: u8,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Pulse<'a> {
    protocol: u8,
    session: &'a str,
    issued_at: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct KeepState<'a> {
    protocol: u8,
    session: &'a str,
    token: &'a str,
    issued_at: u64,
}
#[derive(Serialize)]
struct State<'a> {
    protocol: u8,
    session: &'a str,
    state: &'static str,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Action<'a> {
    kind: &'a str,
    key: Option<&'a str>,
    button: Option<&'a str>,
    #[serde(default)]
    hold_ms: u8,
    slot: Option<u8>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request<'a> {
    protocol: u8,
    session: &'a str,
    seq: u16,
    token: &'a str,
    issued_at: u64,
    not_after: u64,
    #[serde(borrow)]
    action: Action<'a>,
}
#[derive(Serialize)]
struct Receipt<'a> {
    protocol: u8,
    session: &'a str,
    seq: u16,
    token: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}

fn parse<'a, T: Deserialize<'a>>(f: Frame<'a>) -> Option<T> {
    let (v, n) = serde_json_core::from_slice(f.payload).ok()?;
    (n == f.payload.len()).then_some(v)
}
fn hex(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn token_value(s: &str) -> Option<u128> {
    if !hex(s, 32) {
        return None;
    }
    let mut value = 0u128;
    for b in s.bytes() {
        let digit = match b {
            b'0'..=b'9' => b - b'0',
            b'a'..=b'f' => b - b'a' + 10,
            _ => return None,
        };
        value = (value << 4) | u128::from(digit);
    }
    Some(value)
}
fn token_hex(token: u128, out: &mut [u8; 32]) -> &str {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    for (i, b) in out.iter_mut().enumerate() {
        *b = DIGITS[((token >> (4 * (31 - i))) & 15) as usize];
    }
    str::from_utf8(out).unwrap_or("")
}
fn stroke_has_output(stroke: &Stroke) -> bool {
    stroke.usages[0] != 0 || stroke.button != 0
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Version {
    V2,
    V3,
}

struct Permission {
    since: u64,
    duration: u64,
    epoch: u64,
    heartbeat: u64,
    last_beat: u16,
    limit: u8,
    allowed: Vec<u16, MAX_ALLOWED>,
    patterns: Vec<Stroke, MAX_STROKES>,
    used: usize,
    tokens: [u128; MAX_ACTIONS_V3],
}
impl Permission {
    fn now(&self, ms: u64) -> u64 {
        self.epoch.saturating_add(ms.saturating_sub(self.since))
    }
    fn current(&self, ms: u64) -> bool {
        ms >= self.since
            && ms - self.since < self.duration
            && ms >= self.heartbeat
            && ms - self.heartbeat < LEASE_MS
    }
}
#[derive(Clone, Copy)]
struct Pending {
    seq: u16,
    token: u128,
    stroke: Stroke,
    state: bool,
    not_after: u64,
}
pub struct Board {
    session: String<16>,
    nonce: String<32>,
    device: String<40>,
    id: &'static str,
    version: Version,
    counter: u64,
    hello_at: u64,
    can_grant: bool,
    grant: Option<Permission>,
    status_seq: u16,
    pending: Option<Pending>,
    fault: bool,
    held: Stroke,
    held_active: bool,
    hold_since: u64,
    hold_lease: u64,
    hold_seq: u16,
    hold_token: u128,
}

impl Board {
    pub fn new(id: &'static str, boot_seed: u64) -> Self {
        let version = if matches!(id, RAM_ID_V3 | FLASH_ID_V3 | TEST_ID_V3) {
            Version::V3
        } else {
            Version::V2
        };
        Self {
            session: String::new(),
            nonce: String::new(),
            device: String::new(),
            id,
            version,
            counter: boot_seed,
            hello_at: 0,
            can_grant: false,
            grant: None,
            status_seq: 0,
            pending: None,
            fault: false,
            held: Stroke::default(),
            held_active: false,
            hold_since: 0,
            hold_lease: 0,
            hold_seq: 0,
            hold_token: 0,
        }
    }
    pub fn connected(&self) -> bool {
        !self.session.is_empty()
    }
    pub fn pending(&self) -> bool {
        self.pending.is_some()
    }
    pub fn granted(&self) -> bool {
        self.grant.is_some()
    }
    pub fn held(&self) -> bool {
        self.held_active
    }
    pub fn held_state(&self) -> Option<Stroke> {
        self.held_active.then_some(self.held)
    }
    pub fn disarm(&mut self) {
        self.grant = None;
        self.can_grant = false;
        self.pending = None;
        self.held = Stroke::default();
        self.held_active = false;
        self.hold_since = 0;
        self.hold_lease = 0;
        self.hold_seq = 0;
        self.hold_token = 0;
    }
    pub fn disconnect(&mut self) {
        self.disarm();
        self.session.clear();
        self.nonce.clear();
        self.device.clear();
        self.fault = false;
    }
    fn fail(&mut self) {
        self.disarm();
        self.fault = true;
    }
    // A grant cannot be renewed by a late keepalive. A fresh HELLO and human grant are required.
    pub fn tick(&mut self, ms: u64) {
        if self.grant.as_ref().is_some_and(|g| !g.current(ms)) {
            self.fail();
            return;
        }
        if self.version == Version::V3 && self.grant.is_some() && self.held_active {
            let hold_expired = ms < self.hold_since
                || ms.saturating_sub(self.hold_since) >= MAX_DOWN_MS_V3;
            let lease_expired =
                ms < self.hold_lease || ms.saturating_sub(self.hold_lease) >= STATE_LEASE_MS;
            if hold_expired || lease_expired {
                self.fail();
            }
        }
    }
    pub fn status(&mut self, tx: &mut Packet) {
        if !self.connected() {
            return;
        }
        self.status_seq = self.status_seq.saturating_add(1);
        let state = if self.fault || self.status_seq == u16::MAX {
            "fault"
        } else {
            "ready"
        };
        tx.encode(
            STATUS,
            self.status_seq,
            &State {
                protocol: 1,
                session: &self.session,
                state,
            },
        );
    }
    fn receive_hello(&mut self, f: Frame<'_>, ms: u64, tx: &mut Packet) {
        self.disconnect();
        let Some(h) = parse::<Hello>(f) else { return };
        if f.seq != 0
            || h.protocol != 1
            || !hex(h.session, 16)
            || !hex(h.nonce, 32)
            || !(h.capabilities.as_slice() == ["keyTap", "mouseClick"]
                || h.capabilities.as_slice() == ["keyTap", "mouseClick", "pointClick"])
        {
            return;
        }
        self.hello_at = ms;
        self.status_seq = 0;
        self.counter = self.counter.wrapping_add(1);
        let _ = write!(&mut self.device, "{}{:016x}", DEVICE_PREFIX, self.counter);
        let _ = self.session.push_str(h.session);
        let _ = self.nonce.push_str(h.nonce);
        self.can_grant = matches!(
            self.id,
            RAM_ID | FLASH_ID | RAM_ID_V3 | FLASH_ID_V3
        );
        let caps: &[&str] = match (self.version, self.can_grant) {
            (Version::V3, true) => &[
                "keyTap",
                "mouseClick",
                "pointClick",
                "status",
                "heldState",
            ],
            (Version::V3, false) => &["status"],
            (Version::V2, true) => &["keyTap", "mouseClick", "pointClick", "status"],
            (Version::V2, false) => &["status"],
        };
        let limits = (self.version == Version::V3).then_some(Limits {
            max_actions: MAX_ACTIONS_V3 as u8,
            max_run_ms: MAX_RUN_MS_V3 as u32,
            max_hold_ms: MAX_DOWN_MS_V3 as u32,
            max_patterns: MAX_STROKES as u8,
            state_lease_ms: STATE_LEASE_MS as u16,
        });
        tx.encode(
            WELCOME,
            0,
            &Welcome {
                protocol: 1,
                session: h.session,
                nonce: h.nonce,
                device: &self.device,
                firmware: self.id,
                capabilities: caps,
                limits,
            },
        );
    }
    fn authorize(&mut self, f: Frame<'_>, ms: u64, tx: &mut Packet) {
        let Some(g) = parse::<Grant>(f) else {
            return self.fail();
        };
        if f.seq != 0
            || g.protocol != 1
            || !self.can_grant
            || self.grant.is_some()
            || self.session.as_str() != g.session
            || self.nonce.as_str() != g.nonce
            || self.device.as_str() != g.device
            || ms < self.hello_at
            || ms - self.hello_at >= 500
            || g.issued_at == 0
            || g.issued_at > 9_007_199_254_740_991
            || (g.allowed.is_empty() && g.patterns.is_empty())
            || g.patterns.len() + g.allowed.len() > MAX_ALLOWED
            || !g.allowed.iter().all(|&code| Tap::valid_code(code))
        {
            return self.fail();
        }
        let (duration, max_actions) = match self.version {
            Version::V2 => {
                if g.duration_ms.is_some() {
                    return self.fail();
                }
                (RUN_MS, MAX_ACTIONS)
            }
            Version::V3 => {
                let duration = g.duration_ms.unwrap_or(RUN_MS);
                if !(1_000..=MAX_RUN_MS_V3).contains(&duration) {
                    return self.fail();
                }
                (duration, MAX_ACTIONS_V3)
            }
        };
        if !(1..=max_actions).contains(&usize::from(g.limit)) {
            return self.fail();
        }
        let mut patterns = Vec::new();
        for id in &g.patterns {
            let decoded = if self.version == Version::V3 {
                Stroke::decode_v3(id)
            } else {
                Stroke::decode(id)
            };
            let Some(s) = decoded else {
                return self.fail();
            };
            if patterns.push(s).is_err() {
                return self.fail();
            }
        }
        self.can_grant = false;
        self.grant = Some(Permission {
            patterns,
            since: ms,
            duration,
            epoch: g.issued_at,
            heartbeat: ms,
            last_beat: 0,
            limit: g.limit,
            allowed: g.allowed,
            used: 0,
            tokens: [0; MAX_ACTIONS_V3],
        });
        tx.encode(
            ARMED,
            0,
            &Pulse {
                protocol: 1,
                session: g.session,
                issued_at: g.issued_at,
            },
        );
    }
    fn pulse(&mut self, f: Frame<'_>, ms: u64) {
        let Some(p) = parse::<Pulse>(f) else {
            return self.fail();
        };
        let Some(g) = self.grant.as_mut() else {
            return self.fail();
        };
        let now = g.now(ms);
        if p.protocol != 1
            || p.session != self.session.as_str()
            || g.last_beat.checked_add(1) != Some(f.seq)
            || p.issued_at.abs_diff(now) > 75
        {
            return self.fail();
        }
        g.heartbeat = ms;
        g.last_beat = f.seq;
    }
    fn keep_state(&mut self, f: Frame<'_>, ms: u64) {
        if self.version != Version::V3 {
            return self.fail();
        }
        let Some(k) = parse::<KeepState>(f) else {
            return self.fail();
        };
        let Some(token) = token_value(k.token) else {
            return self.fail();
        };
        let valid = if let Some(g) = self.grant.as_ref() {
            self.held_active
                && k.protocol == 1
                && k.session == self.session.as_str()
                && token == self.hold_token
                && self.hold_seq.checked_add(1) == Some(f.seq)
                && k.issued_at.abs_diff(g.now(ms)) <= 75
        } else {
            false
        };
        if !valid {
            return self.fail();
        }
        self.hold_seq = f.seq;
        self.hold_lease = ms;
    }
    fn start(&mut self, f: Frame<'_>, ms: u64, tx: &mut Packet) -> Option<Instruction> {
        let Some(q) = parse::<Request>(f) else {
            self.fail();
            return None;
        };
        let Some(token) = token_value(q.token) else {
            self.fail();
            return None;
        };
        if q.protocol != 1
            || q.session != self.session.as_str()
            || q.seq != f.seq
        {
            self.fail();
            return None;
        }
        let tap = Tap::parse(
            q.action.kind,
            q.action.key,
            q.action.button,
            q.action.hold_ms,
        );
        let extended = q.action.kind == "stroke"
            && q.action.key.is_none()
            && q.action.button.is_none()
            && q.action.hold_ms == 0;
        if !extended && q.action.slot.is_some() {
            self.fail();
            return None;
        }
        let stroke = if extended {
            self.grant.as_ref().and_then(|g| {
                q.action
                    .slot
                    .and_then(|slot| g.patterns.get(usize::from(slot)).copied())
            })
        } else {
            tap.map(Stroke::from)
        };
        let version = self.version;
        let pending_now = self.pending.is_some();
        let held_active = self.held_active;
        let held = self.held;
        let hold_since = self.hold_since;
        let checked = if self.grant.is_none() {
            Err("not_armed")
        } else if stroke.is_none() {
            Err("unsupported")
        } else if let (Some(g), Some(t)) = (self.grant.as_mut(), stroke) {
            let is_state = version == Version::V3 && t.motion == STATE;
            let now = g.now(ms);
            let elapsed = ms.saturating_sub(g.since);
            let end = now.saturating_add(t.budget());
            let incompatible =
                version == Version::V3 && !is_state && held_active && !t.compatible_with_held(&held);
            let hold_expired = version == Version::V3
                && !is_state
                && held_active
                && (ms < hold_since
                    || ms
                        .saturating_sub(hold_since)
                        .saturating_add(t.budget())
                        >= MAX_DOWN_MS_V3);
            if pending_now || g.used >= usize::from(g.limit) || usize::from(q.seq) != g.used + 1 {
                Err("sequence_error")
            } else if !extended && !tap.is_some_and(|a| g.allowed.contains(&a.code())) {
                Err("not_allowed")
            } else if incompatible {
                Err("incompatible")
            } else if q.issued_at < g.epoch
                || q.issued_at.abs_diff(now) > 75
                || q.not_after <= q.issued_at
                || q.not_after - q.issued_at
                    > if extended {
                        t.budget().saturating_add(600)
                    } else {
                        2000
                    }
                || end >= q.not_after
                || elapsed.saturating_add(t.budget()) >= g.duration
                || hold_expired
            {
                Err("expired")
            } else if g.tokens[..g.used].contains(&token) {
                Err("replayed_token")
            } else {
                g.tokens[g.used] = token;
                g.used += 1;
                Ok((
                    Pending {
                        seq: q.seq,
                        token,
                        stroke: t,
                        state: is_state,
                        not_after: q.not_after,
                    },
                    t,
                ))
            }
        } else {
            Err("unsupported")
        };
        match checked {
            Ok((pending, stroke)) => {
                self.pending = Some(pending);
                Some(Instruction::Start(stroke))
            }
            Err(why) => {
                self.fail();
                tx.encode(
                    NACK,
                    f.seq,
                    &Receipt {
                        protocol: 1,
                        session: q.session,
                        seq: f.seq,
                        token: q.token,
                        reason: Some(why),
                    },
                );
                None
            }
        }
    }
    pub fn receive(&mut self, f: Frame<'_>, ms: u64, tx: &mut Packet) -> Option<Instruction> {
        self.tick(ms);
        match f.kind {
            HELLO => self.receive_hello(f, ms, tx),
            ARM => self.authorize(f, ms, tx),
            KEEPALIVE => self.pulse(f, ms),
            KEEP_STATE => self.keep_state(f, ms),
            ACTION => return self.start(f, ms, tx),
            NUDGE => {
                let valid = parse::<Nudge>(f).and_then(|q| {
                    let token = token_value(q.token)?;
                    let g = self.grant.as_ref()?;
                    let pending = self.pending.as_ref()?;
                    (pending.seq == f.seq
                        && usize::from(f.seq) == g.used
                        && g.used > 0
                        && !pending.state
                        && q.protocol == 1
                        && q.session == self.session.as_str()
                        && token == pending.token
                        && q.issued_at.abs_diff(g.now(ms)) <= 75)
                        .then_some(Instruction::Nudge {
                            step: q.step,
                            dx: q.dx,
                            dy: q.dy,
                        })
                });
                if let Some(command) = valid {
                    return Some(command);
                }
                self.fail();
            }
            STOP => self.disconnect(),
            _ => self.fail(),
        }
        None
    }
    pub fn moved(&mut self, step: u8, tx: &mut Packet) {
        let Some(p) = self.pending else { return };
        let mut encoded = [0u8; 32];
        let token = token_hex(p.token, &mut encoded);
        tx.encode(
            MOVED,
            p.seq,
            &Moved {
                protocol: 1,
                session: &self.session,
                token,
                step,
            },
        );
    }
    // Only the USB worker calls this after a successful release or state commit report.
    pub fn released(&mut self, ms: u64, tx: &mut Packet) {
        self.tick(ms);
        let Some(p) = self.pending.take() else {
            return;
        };
        let Some(g) = self.grant.as_ref() else {
            return;
        };
        if self.version == Version::V3 && g.now(ms) >= p.not_after {
            return self.fail();
        }
        if p.state {
            if stroke_has_output(&p.stroke) {
                if !self.held_active {
                    self.hold_since = ms;
                }
                self.held = p.stroke;
                self.held_active = true;
                self.hold_lease = ms;
                self.hold_seq = 0;
                self.hold_token = p.token;
            } else {
                self.held = Stroke::default();
                self.held_active = false;
                self.hold_since = 0;
                self.hold_lease = 0;
                self.hold_seq = 0;
                self.hold_token = 0;
            }
        }
        let mut encoded = [0u8; 32];
        let token = token_hex(p.token, &mut encoded);
        tx.encode(
            ACK,
            p.seq,
            &Receipt {
                protocol: 1,
                session: &self.session,
                seq: p.seq,
                token,
                reason: None,
            },
        );
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadEvent {
    Hello,
    Command(Instruction),
    Stop,
}

pub struct FrameReader {
    decoder: Decoder,
    issued: bool,
}
impl Default for FrameReader {
    fn default() -> Self {
        Self::new()
    }
}
impl FrameReader {
    pub const fn new() -> Self {
        Self {
            decoder: Decoder::new(),
            issued: false,
        }
    }
    pub fn reset(&mut self) {
        self.decoder.reset();
        self.issued = false;
    }
    pub fn begin_read(&mut self) {
        self.issued = false;
    }
    pub fn push(
        &mut self,
        byte: u8,
        ms: u64,
        board: &mut Board,
        tx: &mut Packet,
    ) -> Option<ReadEvent> {
        let Some(frame) = self.decoder.push(byte, ms) else {
            return self.decoder.failed().then_some(ReadEvent::Stop);
        };
        if frame.kind == STOP {
            board.receive(frame, ms, tx);
            return Some(ReadEvent::Stop);
        }
        if matches!(frame.kind, KEEPALIVE | KEEP_STATE) {
            board.receive(frame, ms, tx);
            return (!board.granted()).then_some(ReadEvent::Stop);
        }
        if !tx.bytes().is_empty()
            || self.issued
            || (frame.kind == ACTION && board.pending())
        {
            return Some(ReadEvent::Stop);
        }
        let response = board.receive(frame, ms, tx);
        match frame.kind {
            HELLO => {
                if tx.bytes().is_empty() {
                    Some(ReadEvent::Stop)
                } else {
                    Some(ReadEvent::Hello)
                }
            }
            ARM => {
                if tx.bytes().is_empty() {
                    Some(ReadEvent::Stop)
                } else {
                    None
                }
            }
            ACTION | NUDGE => match response {
                Some(command) => {
                    self.issued = true;
                    Some(ReadEvent::Command(command))
                }
                None => Some(ReadEvent::Stop),
            },
            _ => Some(ReadEvent::Stop),
        }
    }
}
