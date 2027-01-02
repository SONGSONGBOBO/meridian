#![no_std]

mod board;
mod gesture;
pub use gesture::*;
mod frame;
pub use board::*;
pub use frame::*;

// pid.codes 1209:0001/0002 are shared in-house test IDs, not unique.
// Never distribute a device with these IDs. Allocate a production VID/PID first.
pub const VID: u16 = 0x1209;
pub const DIAG_PID: u16 = 1;
pub const INPUT_PID: u16 = 2;
pub const DEVICE_PREFIX: &str = "meridian-pico2-";
pub const SERIAL_PREFIX: &str = "MRV1-";
pub const RAM_ID: &str = "mrv1-rust-ram-2";
pub const FLASH_ID: &str = "mrv1-rust-flash-2";
pub const TEST_ID: &str = "mrv1-rust-test-2";
pub const RAM_ID_V3: &str = "mrv1-rust-ram-3";
pub const FLASH_ID_V3: &str = "mrv1-rust-flash-3";
pub const TEST_ID_V3: &str = "mrv1-rust-test-3";

pub const HELLO: u8 = 1;
pub const WELCOME: u8 = 2;
pub const ACTION: u8 = 0x10;
pub const ACK: u8 = 0x11;
pub const NACK: u8 = 0x12;
pub const STATUS: u8 = 0x20;
pub const ARM: u8 = 0x21;
pub const ARMED: u8 = 0x22;
pub const KEEPALIVE: u8 = 0x23;
pub const STOP: u8 = 0x24;
pub const NUDGE: u8 = 0x25;
pub const MOVED: u8 = 0x26;
pub const KEEP_STATE: u8 = 0x27;
pub const LEASE_MS: u64 = 240;
pub const STATE_LEASE_MS: u64 = 450;
pub const RUN_MS: u64 = 30_000;
pub const MAX_RUN_MS_V3: u64 = 120_000;
pub const MAX_ACTIONS: usize = 5;
pub const MAX_ACTIONS_V3: usize = 64;
pub const MAX_ALLOWED: usize = 24;

pub const KEYS: [(&str, u8); 95] = [
    ("KeyA", 4),
    ("KeyB", 5),
    ("KeyC", 6),
    ("KeyD", 7),
    ("KeyE", 8),
    ("KeyF", 9),
    ("KeyG", 10),
    ("KeyH", 11),
    ("KeyI", 12),
    ("KeyJ", 13),
    ("KeyK", 14),
    ("KeyL", 15),
    ("KeyM", 16),
    ("KeyN", 17),
    ("KeyO", 18),
    ("KeyP", 19),
    ("KeyQ", 20),
    ("KeyR", 21),
    ("KeyS", 22),
    ("KeyT", 23),
    ("KeyU", 24),
    ("KeyV", 25),
    ("KeyW", 26),
    ("KeyX", 27),
    ("KeyY", 28),
    ("KeyZ", 29),
    ("Digit1", 30),
    ("Digit2", 31),
    ("Digit3", 32),
    ("Digit4", 33),
    ("Digit5", 34),
    ("Digit6", 35),
    ("Digit7", 36),
    ("Digit8", 37),
    ("Digit9", 38),
    ("Digit0", 39),
    ("Enter", 40),
    ("Backspace", 42),
    ("Tab", 43),
    ("Space", 44),
    ("Minus", 45),
    ("Equal", 46),
    ("BracketLeft", 47),
    ("BracketRight", 48),
    ("Backslash", 49),
    ("Semicolon", 51),
    ("Quote", 52),
    ("Backquote", 53),
    ("Comma", 54),
    ("Period", 55),
    ("Slash", 56),
    ("F1", 58),
    ("F2", 59),
    ("F3", 60),
    ("F4", 61),
    ("F5", 62),
    ("F6", 63),
    ("F7", 64),
    ("F8", 65),
    ("F9", 66),
    ("F10", 67),
    ("F11", 68),
    ("F12", 69),
    ("Insert", 73),
    ("Home", 74),
    ("PageUp", 75),
    ("Delete", 76),
    ("End", 77),
    ("PageDown", 78),
    ("ArrowRight", 79),
    ("ArrowLeft", 80),
    ("ArrowDown", 81),
    ("ArrowUp", 82),
    ("NumpadDivide", 84),
    ("NumpadMultiply", 85),
    ("NumpadSubtract", 86),
    ("NumpadAdd", 87),
    ("NumpadEnter", 88),
    ("Numpad1", 89),
    ("Numpad2", 90),
    ("Numpad3", 91),
    ("Numpad4", 92),
    ("Numpad5", 93),
    ("Numpad6", 94),
    ("Numpad7", 95),
    ("Numpad8", 96),
    ("Numpad9", 97),
    ("Numpad0", 98),
    ("NumpadDecimal", 99),
    ("ControlLeft", 224),
    ("ShiftLeft", 225),
    ("AltLeft", 226),
    ("ControlRight", 228),
    ("ShiftRight", 229),
    ("AltRight", 230),
];
pub const BUTTONS: [(&str, u8); 5] = [
    ("left", 1),
    ("right", 2),
    ("middle", 4),
    ("back", 8),
    ("forward", 16),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Output {
    Key(u8),
    Button(u8),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tap {
    pub output: Output,
    pub hold: u8,
}

impl Tap {
    pub fn parse(kind: &str, key: Option<&str>, button: Option<&str>, hold: u8) -> Option<Self> {
        if !(30..=200).contains(&hold) {
            return None;
        }
        let output = match (kind, key, button) {
            ("keyTap", Some(k), None) => Output::Key(KEYS.iter().find(|v| v.0 == k)?.1),
            ("mouseClick", None, Some(b)) => Output::Button(BUTTONS.iter().find(|v| v.0 == b)?.1),
            _ => return None,
        };
        Some(Self { output, hold })
    }
    pub fn code(self) -> u16 {
        let k = match self.output {
            Output::Key(k) => k,
            Output::Button(b) => 0x80 | b,
        };
        u16::from_be_bytes([k, self.hold])
    }
    pub fn valid_code(code: u16) -> bool {
        let [k, h] = code.to_be_bytes();
        (30..=200).contains(&h)
            && (KEYS.iter().any(|v| v.1 == k) || BUTTONS.iter().any(|v| v.1 | 0x80 == k))
    }
}
