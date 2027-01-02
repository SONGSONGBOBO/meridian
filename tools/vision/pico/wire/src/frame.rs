use serde::Serialize;
pub const MAX_PAYLOAD: usize = 1024;
pub const MAX_FRAME: usize = MAX_PAYLOAD + 14;
const MAGIC: &[u8; 4] = b"MRV1";

pub fn crc32(data: &[u8]) -> u32 {
    let mut crc = u32::MAX;
    for b in data {
        crc ^= u32::from(*b);
        for _ in 0..8 {
            crc = (crc >> 1) ^ if crc & 1 == 1 { 0xedb88320 } else { 0 };
        }
    }
    !crc
}

#[derive(Clone, Copy, Debug)]
pub struct Frame<'a> {
    pub kind: u8,
    pub seq: u16,
    pub payload: &'a [u8],
}

pub struct Packet {
    bytes: [u8; MAX_FRAME],
    len: usize,
}
impl Default for Packet {
    fn default() -> Self {
        Self::new()
    }
}
impl Packet {
    pub const fn new() -> Self {
        Self {
            bytes: [0; MAX_FRAME],
            len: 0,
        }
    }
    pub fn encode(&mut self, kind: u8, seq: u16, p: &impl Serialize) -> bool {
        self.len = 0;
        let Ok(n) = serde_json_core::to_slice(p, &mut self.bytes[10..10 + MAX_PAYLOAD]) else {
            return false;
        };
        self.bytes[..4].copy_from_slice(MAGIC);
        self.bytes[4] = 1;
        self.bytes[5] = kind;
        self.bytes[6..8].copy_from_slice(&seq.to_be_bytes());
        self.bytes[8..10].copy_from_slice(&(n as u16).to_be_bytes());
        let sum = crc32(&self.bytes[4..n + 10]);
        self.bytes[n + 10..n + 14].copy_from_slice(&sum.to_be_bytes());
        self.len = n + 14;
        true
    }
    pub fn bytes(&self) -> &[u8] {
        &self.bytes[..self.len]
    }
    pub fn clear(&mut self) {
        self.len = 0;
    }
}

pub struct Decoder {
    bytes: [u8; MAX_FRAME],
    used: usize,
    last: u64,
    failed: bool,
}
impl Default for Decoder {
    fn default() -> Self {
        Self::new()
    }
}
impl Decoder {
    pub const fn new() -> Self {
        Self {
            bytes: [0; MAX_FRAME],
            used: 0,
            last: 0,
            failed: false,
        }
    }
    pub fn reset(&mut self) {
        self.used = 0;
        self.failed = false;
    }
    pub fn failed(&self) -> bool {
        self.failed
    }
    pub fn push(&mut self, b: u8, ms: u64) -> Option<Frame<'_>> {
        if self.used > 0 && (ms < self.last || ms - self.last > 150) {
            self.used = 0
        }
        self.last = ms;
        if self.used < 4 && MAGIC[self.used] != b {
            self.used = usize::from(b == MAGIC[0]);
            self.bytes[0] = MAGIC[0];
            return None;
        }
        self.bytes[self.used] = b;
        self.used += 1;
        if self.used < 10 {
            return None;
        }
        let n = u16::from_be_bytes([self.bytes[8], self.bytes[9]]) as usize;
        if self.bytes[4] != 1 || n > MAX_PAYLOAD || n == 0 {
            self.used = 0;
            self.failed = true;
            return None;
        }
        if self.used < n + 14 {
            return None;
        }
        self.used = 0;
        if self.bytes[n + 10..n + 14] != crc32(&self.bytes[4..n + 10]).to_be_bytes() {
            self.failed = true;
            return None;
        }
        Some(Frame {
            kind: self.bytes[5],
            seq: u16::from_be_bytes([self.bytes[6], self.bytes[7]]),
            payload: &self.bytes[10..n + 10],
        })
    }
}
