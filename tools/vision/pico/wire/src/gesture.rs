//! Finite, no-heap input envelopes. No script, unbounded key-down or background queue.
use crate::{Output, Tap, BUTTONS, KEYS};
use heapless::String;
pub const MAX_STROKES: usize = 20;
pub const MAX_MOVE_STEPS: u8 = 96;
pub const MAX_MOVE_MS: u64 = 1200;
pub const MAX_DOWN_MS: u64 = 3000;
pub const MAX_DOWN_MS_V3: u64 = 30_000;
pub const GAP_MS: u64 = 85;
pub const HERE: u8 = 0;
pub const SEEK: u8 = 1;
pub const DRAG: u8 = 2;
pub const STATE: u8 = 3;
pub type Pattern = String<32>;

#[derive(Debug, Copy, Clone, Default, Eq, PartialEq)]
pub struct Stroke {
    // Nonzero usages first. The first 'anchors' remain held across the pulse(s).
    pub usages: [u8; 6],
    pub anchors: u8,
    pub button: u8,
    pub lead: u16,
    pub hold: u16,
    pub tail: u16,
    pub twice: bool,
    pub motion: u8,
    pub wheel: i8,
}

impl From<Tap> for Stroke {
    fn from(t: Tap) -> Self {
        let mut s = Self {
            hold: t.hold.into(),
            ..Self::default()
        };
        match t.output {
            Output::Key(k) => s.usages[0] = k,
            Output::Button(b) => s.button = b,
        }
        s
    }
}
impl Stroke {
    pub fn duration(self) -> u64 {
        if self.motion == STATE {
            return 0;
        }
        u64::from(self.lead)
            + u64::from(self.tail)
            + if self.twice {
                u64::from(self.hold) * 2 + GAP_MS
            } else {
                u64::from(self.hold)
            }
    }
    pub fn budget(self) -> u64 {
        if self.motion == STATE {
            return 0;
        }
        self.duration() + if self.motion != HERE { MAX_MOVE_MS } else { 0 }
    }
    pub fn is_pointer(&self) -> bool {
        if self.motion == STATE {
            return self.button != 0;
        }
        self.motion != HERE || self.button != 0 || self.wheel != 0
    }
    pub fn valid(&self) -> bool {
        self.valid_with(MAX_DOWN_MS)
    }
    pub fn valid_v3(&self) -> bool {
        if self.motion == STATE {
            let n = self.usages.iter().take_while(|&&v| v != 0).count();
            if self.usages[n..].iter().any(|&k| k != 0)
                || self.anchors != 0
                || self.lead != 0
                || self.hold != 0
                || self.tail != 0
                || self.twice
                || self.wheel != 0
                || (self.button != 0 && !BUTTONS.iter().any(|v| v.1 == self.button))
            {
                return false;
            }
            return self.usages[..n].iter().enumerate().all(|(i, &k)| {
                k < 224
                    && KEYS.iter().any(|v| v.1 == k)
                    && !self.usages[..i].contains(&k)
            });
        }
        self.valid_with(MAX_DOWN_MS_V3)
    }
    fn valid_with(&self, max_down_ms: u64) -> bool {
        let n = self.usages.iter().take_while(|&&v| v != 0).count();
        if self.usages[n..].iter().any(|&k| k != 0)
            || self.anchors as usize > n
            || self.motion > DRAG
            || self.duration() > max_down_ms
            || !(30..=max_down_ms.min(u64::from(u16::MAX)) as u16).contains(&self.hold)
            || self.lead > 1500
            || self.tail > 1500
            || (self.anchors == 0 && (self.lead > 0 || self.tail > 0))
            || (self.button != 0 && !BUTTONS.iter().any(|v| v.1 == self.button))
        {
            return false;
        }
        let mut modifier = 0;
        for (i, &k) in self.usages[..n].iter().enumerate() {
            if !KEYS.iter().any(|v| v.1 == k) || self.usages[..i].contains(&k) {
                return false;
            }
            if k >= 224 {
                if modifier != 0 {
                    return false;
                }
                modifier = k;
            }
        }
        // Never generate OS chords (Alt+Tab/F4, Ctrl+Esc, Win, Ctrl+Alt+..., etc.).
        if modifier != 0 {
            if self.is_pointer() || self.twice {
                return false;
            }
            let shift = matches!(modifier, 225 | 229);
            if self.usages[..n].iter().any(|&k| {
                k != modifier && !(79..=82).contains(&k) && !(shift && (4..=39).contains(&k))
            }) {
                return false;
            }
        }
        if self.wheel != 0
            && (self.button != 0
                || self.motion != HERE
                || self.twice
                || self.wheel.unsigned_abs() > 8)
        {
            return false;
        }
        if self.motion == DRAG && (self.button != 1 || self.twice || n != 0 || self.hold > 500) {
            return false;
        }
        if self.twice && (self.hold > 150 || (n == self.anchors as usize && self.button == 0)) {
            return false;
        }
        (n > 0 || self.is_pointer()) && (n > self.anchors as usize || self.is_pointer())
    }
    pub fn compatible_with_held(&self, held: &Stroke) -> bool {
        if held.motion != STATE || !held.valid_v3() || !self.valid_v3() {
            return false;
        }
        if self.motion == STATE {
            return true;
        }
        let held_keys = held.usages.iter().take_while(|&&k| k != 0).count();
        let action_keys = self.usages.iter().take_while(|&&k| k != 0).count();
        if held_keys + action_keys > 6
            || held.usages[..held_keys]
                .iter()
                .any(|k| self.usages[..action_keys].contains(k))
        {
            return false;
        }
        let held_active = held_keys != 0 || held.button != 0;
        if held_active
            && (self.usages[..action_keys].iter().any(|&k| k >= 224)
                || (held.button != 0 && self.is_pointer()))
        {
            return false;
        }
        true
    }
    pub fn encode(self) -> Pattern {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut bytes = [0u8; 16];
        bytes[..6].copy_from_slice(&self.usages);
        bytes[6] = self.anchors | (u8::from(self.twice) << 7);
        bytes[7] = self.button;
        bytes[8..10].copy_from_slice(&self.lead.to_be_bytes());
        bytes[10..12].copy_from_slice(&self.hold.to_be_bytes());
        bytes[12..14].copy_from_slice(&self.tail.to_be_bytes());
        bytes[14] = self.motion;
        bytes[15] = self.wheel as u8;
        let mut out = Pattern::new();
        for b in bytes {
            for h in [b >> 4, b & 15] {
                let _ = out.push(HEX[h as usize] as char);
            }
        }
        out
    }
    pub fn decode(s: &str) -> Option<Self> {
        let stroke = Self::parse(s)?;
        stroke.valid().then_some(stroke)
    }
    pub fn decode_v3(s: &str) -> Option<Self> {
        let stroke = Self::parse(s)?;
        stroke.valid_v3().then_some(stroke)
    }
    fn parse(s: &str) -> Option<Self> {
        if s.len() != 32 {
            return None;
        }
        let mut b = [0u8; 16];
        for (i, h) in s.bytes().enumerate() {
            let d = match h {
                b'0'..=b'9' => h - b'0',
                b'a'..=b'f' => h - b'a' + 10,
                _ => return None,
            };
            b[i / 2] = (b[i / 2] << 4) | d;
        }
        let stroke = Self {
            usages: b[..6].try_into().ok()?,
            anchors: b[6] & 127,
            twice: b[6] & 128 != 0,
            button: b[7],
            lead: u16::from_be_bytes([b[8], b[9]]),
            hold: u16::from_be_bytes([b[10], b[11]]),
            tail: u16::from_be_bytes([b[12], b[13]]),
            motion: b[14],
            wheel: b[15] as i8,
        };
        Some(stroke)
    }
    fn keys(&self, anchors_only: bool) -> [u8; 8] {
        let mut out = [0; 8];
        let mut pos = 2;
        let count = if anchors_only {
            self.anchors as usize
        } else {
            6
        };
        for &k in &self.usages[..count] {
            if k >= 224 {
                out[0] |= 1 << (k - 224);
            } else if k != 0 {
                out[pos] = k;
                pos += 1;
            }
        }
        out
    }
}

#[derive(Debug, Copy, Clone, Eq, PartialEq)]
pub enum Instruction {
    Start(Stroke),
    Nudge { step: u8, dx: i8, dy: i8 },
}
#[derive(Debug, Copy, Clone, Eq, PartialEq)]
pub enum Report {
    Keys([u8; 8]),
    Mouse([u8; 5]),
}
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Progress {
    Busy,
    Moved(u8),
    Committed,
    Released,
    Cancelled,
    Fault,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    BeginMove,
    Moving,
    Lead,
    Press,
    Gap,
    Tail,
    Done,
    State,
    Committed,
}
pub struct Playback {
    stroke: Stroke,
    base: Stroke,
    v3: bool,
    phase: Phase,
    started: u64,
    due: u64,
    repeat: bool,
    nudge: Option<(u8, i8, i8)>,
    step: u8,
    keys: [u8; 8],
    buttons: u8,
    blocked: Option<u64>,
}
impl Playback {
    pub fn start(s: Stroke, ms: u64) -> Option<Self> {
        if !s.valid() {
            return None;
        }
        Some(Self {
            stroke: s,
            base: Stroke::default(),
            v3: false,
            phase: if s.motion == HERE {
                Phase::Lead
            } else {
                Phase::BeginMove
            },
            started: ms,
            due: ms,
            repeat: s.twice,
            nudge: None,
            step: 0,
            keys: [0; 8],
            buttons: 0,
            blocked: None,
        })
    }
    pub fn start_v3(s: Stroke, held: Stroke, ms: u64) -> Option<Self> {
        let base = if held == Stroke::default() {
            Stroke {
                motion: STATE,
                ..Stroke::default()
            }
        } else if held.motion == STATE && held.valid_v3() {
            held
        } else {
            return None;
        };
        if !s.compatible_with_held(&base) {
            return None;
        }
        let phase = if s.motion == STATE {
            Phase::State
        } else if s.motion == HERE {
            Phase::Lead
        } else {
            Phase::BeginMove
        };
        Some(Self {
            stroke: s,
            base,
            v3: true,
            phase,
            started: ms,
            due: ms,
            repeat: s.twice,
            nudge: None,
            step: 0,
            keys: base.keys(false),
            buttons: base.button,
            blocked: None,
        })
    }
    pub fn nudge(&mut self, step: u8, dx: i8, dy: i8) -> bool {
        if self.phase != Phase::Moving
            || self.nudge.is_some()
            || step != self.step + 1
            || step > MAX_MOVE_STEPS
            || dx.unsigned_abs() > 48
            || dy.unsigned_abs() > 48
        {
            return false;
        }
        self.nudge = Some((step, dx, dy));
        true
    }
    fn output(
        &mut self,
        emit: &mut impl FnMut(Report) -> bool,
        keys: [u8; 8],
        mouse: [u8; 5],
    ) -> bool {
        if self.keys != keys {
            if !emit(Report::Keys(keys)) {
                return false;
            }
            self.keys = keys;
        }
        if self.buttons != mouse[0] || mouse[1..].iter().any(|&n| n != 0) {
            if !emit(Report::Mouse(mouse)) {
                return false;
            }
            self.buttons = mouse[0];
        }
        self.blocked = None;
        true
    }
    fn blocked(&mut self, ms: u64) -> Progress {
        if ms.saturating_sub(*self.blocked.get_or_insert(ms)) >= 25 {
            Progress::Fault
        } else {
            Progress::Busy
        }
    }
    fn with_base(&self, action: [u8; 8]) -> [u8; 8] {
        let mut out = self.base.keys(false);
        out[0] |= action[0];
        let mut pos = 2;
        while pos < out.len() && out[pos] != 0 {
            pos += 1;
        }
        for &key in &action[2..] {
            if key != 0 && pos < out.len() {
                out[pos] = key;
                pos += 1;
            }
        }
        out
    }
    // Every report is nonblocking. Releasing always takes precedence over a scheduled transition.
    pub fn tick(
        &mut self,
        ms: u64,
        enabled: bool,
        mut emit: impl FnMut(Report) -> bool,
    ) -> Progress {
        let s = self.stroke;
        let state = self.v3 && s.motion == STATE;
        let moving =
            !state && matches!(self.phase, Phase::BeginMove | Phase::Moving);
        let age = ms.saturating_sub(self.started);
        if !enabled
            || ms < self.started
            || (!state && age > s.budget() + 50)
            || (moving && age >= MAX_MOVE_MS)
        {
            return if self.output(&mut emit, [0; 8], [0; 5]) {
                Progress::Cancelled
            } else {
                self.blocked(ms)
            };
        }
        if ms < self.due {
            return Progress::Busy;
        }
        let anchors = s.keys(true);
        let base_keys = self.base.keys(false);
        let base_mouse = [self.base.button, 0, 0, 0, 0];
        let mouse = |button| [button, 0, 0, 0, 0];
        match self.phase {
            Phase::BeginMove => {
                let button = if s.motion == DRAG {
                    s.button
                } else {
                    self.base.button
                };
                if !self.output(&mut emit, base_keys, mouse(button)) {
                    return self.blocked(ms);
                }
                self.phase = Phase::Moving;
                return Progress::Moved(0);
            }
            Phase::Moving => {
                let Some((step, dx, dy)) = self.nudge else {
                    return Progress::Busy;
                };
                if dx != 0 || dy != 0 {
                    if !self.output(
                        &mut emit,
                        base_keys,
                        [self.buttons, dx as u8, dy as u8, 0, 0],
                    ) {
                        return self.blocked(ms);
                    }
                    self.step = step;
                    self.nudge = None;
                    return Progress::Moved(step);
                }
                self.phase = if s.motion == DRAG {
                    Phase::Press
                } else {
                    Phase::Lead
                };
                self.nudge = None;
            }
            Phase::Lead => {
                if s.lead > 0 && !self.output(&mut emit, self.with_base(anchors), base_mouse) {
                    return self.blocked(ms);
                }
                self.phase = Phase::Press;
                self.due = ms + u64::from(s.lead);
            }
            Phase::Press => {
                let mouse = if s.is_pointer() {
                    [s.button, 0, 0, s.wheel as u8, 0]
                } else {
                    base_mouse
                };
                if !self.output(&mut emit, self.with_base(s.keys(false)), mouse) {
                    return self.blocked(ms);
                }
                self.phase = if self.repeat { Phase::Gap } else { Phase::Tail };
                self.due = ms + u64::from(s.hold);
            }
            Phase::Gap => {
                if !self.output(&mut emit, self.with_base(anchors), base_mouse) {
                    return self.blocked(ms);
                }
                self.repeat = false;
                self.phase = Phase::Press;
                self.due = ms + GAP_MS;
            }
            Phase::Tail => {
                let keys = if s.tail > 0 {
                    self.with_base(anchors)
                } else {
                    base_keys
                };
                if !self.output(&mut emit, keys, base_mouse) {
                    return self.blocked(ms);
                }
                self.phase = Phase::Done;
                self.due = ms + u64::from(s.tail);
            }
            Phase::Done => {
                if !self.output(&mut emit, base_keys, base_mouse) {
                    return self.blocked(ms);
                }
                return Progress::Released;
            }
            Phase::State => {
                if !self.output(&mut emit, s.keys(false), mouse(s.button)) {
                    return self.blocked(ms);
                }
                self.phase = Phase::Committed;
                return Progress::Committed;
            }
            Phase::Committed => return Progress::Committed,
        }
        Progress::Busy
    }
}
