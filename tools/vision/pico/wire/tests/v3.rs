use meridian_pico_wire::*;
use serde_json::{json, Value};

const SESSION: &str = "aabbccddeeff0022";
const NONCE: &str = "0123456789abcdef0123456789abcdef";

fn frame(kind: u8, seq: u16, p: &Value) -> Vec<u8> {
    let mut bytes = vec![77, 82, 86, 49, 1, kind];
    bytes.extend(seq.to_be_bytes());
    let body = serde_json::to_vec(p).unwrap();
    bytes.extend((body.len() as u16).to_be_bytes());
    bytes.extend(body);
    bytes.extend(crc32(&bytes[4..]).to_be_bytes());
    bytes
}

fn decode(bytes: &[u8]) -> Option<(u8, u16, Value)> {
    let mut d = Decoder::new();
    for &b in bytes {
        if let Some(f) = d.push(b, 0) {
            return Some((f.kind, f.seq, serde_json::from_slice(f.payload).unwrap()));
        }
    }
    None
}

fn token(n: u64) -> String {
    format!("{n:032x}")
}

fn state(keys: &[u8], button: u8) -> Stroke {
    let mut usages = [0; 6];
    usages[..keys.len()].copy_from_slice(keys);
    Stroke {
        usages,
        button,
        motion: STATE,
        ..Default::default()
    }
}

fn tap(key: u8, hold: u16) -> Stroke {
    Stroke {
        usages: [key, 0, 0, 0, 0, 0],
        hold,
        ..Default::default()
    }
}

struct Rig {
    board: Board,
    tx: Packet,
    now: u64,
    arm_at: u64,
    epoch: u64,
    beat: u16,
}

impl Rig {
    fn new(id: &'static str) -> Self {
        let now = 1_000_000;
        Self {
            board: Board::new(id, 123),
            tx: Packet::new(),
            now,
            arm_at: now,
            epoch: now,
            beat: 0,
        }
    }
    fn send(&mut self, kind: u8, seq: u16, p: Value) -> Option<Instruction> {
        let mut d = Decoder::new();
        self.tx.clear();
        for b in frame(kind, seq, &p) {
            if let Some(f) = d.push(b, self.now) {
                return self.board.receive(f, self.now, &mut self.tx);
            }
        }
        panic!("missing frame")
    }
    fn hello(&mut self) -> Value {
        let tap = self.send(
            HELLO,
            0,
            json!({"protocol":1,"session":SESSION,"nonce":NONCE,
                "capabilities":["keyTap","mouseClick"]}),
        );
        assert!(tap.is_none());
        let (kind, seq, welcome) = decode(self.tx.bytes()).unwrap();
        assert_eq!((kind, seq), (WELCOME, 0));
        assert_eq!(welcome["nonce"], NONCE);
        welcome
    }
    fn offer(
        &mut self,
        limit: u8,
        allowed: Vec<u16>,
        patterns: Vec<String>,
        duration_ms: Option<u64>,
    ) -> Value {
        let welcome = self.hello();
        let mut grant = json!({
            "protocol": 1,
            "session": SESSION,
            "nonce": NONCE,
            "device": welcome["device"],
            "issuedAt": self.now,
            "limit": limit,
            "allowed": allowed,
            "patterns": patterns,
        });
        if let Some(duration) = duration_ms {
            grant["durationMs"] = json!(duration);
        }
        grant
    }
    fn arm(
        &mut self,
        limit: u8,
        allowed: Vec<u16>,
        patterns: Vec<String>,
        duration_ms: Option<u64>,
    ) {
        let grant = self.offer(limit, allowed, patterns, duration_ms);
        let issued = grant["issuedAt"].as_u64().unwrap();
        self.send(ARM, 0, grant);
        assert!(self.board.granted());
        assert_eq!(decode(self.tx.bytes()).unwrap().0, ARMED);
        self.arm_at = self.now;
        self.epoch = issued;
        self.beat = 0;
    }
    fn wall(&self) -> u64 {
        self.epoch
            .saturating_add(self.now.saturating_sub(self.arm_at))
    }
    fn beat(&mut self) {
        self.beat = self.beat.checked_add(1).unwrap();
        let issued = self.wall();
        let seq = self.beat;
        self.send(
            KEEPALIVE,
            seq,
            json!({"protocol":1,"session":SESSION,"issuedAt":issued}),
        );
    }
    fn beat_to(&mut self, target: u64) {
        while self.now + 100 <= target {
            self.now += 100;
            self.beat();
        }
        self.now = target;
    }
    fn keep(&mut self, seq: u16, token: &str, issued_at: Option<u64>) {
        let issued = issued_at.unwrap_or_else(|| self.wall());
        self.send(
            KEEP_STATE,
            seq,
            json!({"protocol":1,"session":SESSION,"token":token,"issuedAt":issued}),
        );
    }
    fn request(
        &self,
        seq: u16,
        token: &str,
        action: Value,
        issued_at: u64,
        not_after: u64,
    ) -> Value {
        json!({
            "protocol": 1,
            "session": SESSION,
            "seq": seq,
            "token": token,
            "issuedAt": issued_at,
            "notAfter": not_after,
            "action": action,
        })
    }
    fn stroke_request(
        &self,
        seq: u16,
        token: &str,
        slot: u8,
        issued_at: u64,
        not_after: u64,
    ) -> Value {
        self.request(
            seq,
            token,
            json!({"kind":"stroke","slot":slot}),
            issued_at,
            not_after,
        )
    }
    fn send_action(&mut self, seq: u16, token: &str, action: Value, at: u64) -> Option<Instruction> {
        self.now = at;
        let issued = self.wall();
        let request = self.request(seq, token, action, issued, issued + 1_000);
        self.send(ACTION, seq, request)
    }
}

#[test]
fn v3_identifiers_welcome_limits_and_version_isolation() {
    assert_eq!(RAM_ID_V3, "mrv1-rust-ram-3");
    assert_eq!(FLASH_ID_V3, "mrv1-rust-flash-3");
    assert_eq!(TEST_ID_V3, "mrv1-rust-test-3");
    assert_eq!(MAX_ACTIONS_V3, 64);
    assert_eq!(MAX_RUN_MS_V3, 120_000);
    assert_eq!(MAX_DOWN_MS_V3, 30_000);
    assert_eq!(STATE, 3);
    assert_eq!(KEEP_STATE, 0x27);
    assert_eq!(STATE_LEASE_MS, 450);
    assert_eq!((MAX_ACTIONS, RUN_MS, MAX_DOWN_MS), (5, 30_000, 3_000));
    assert_eq!(
        (RAM_ID, FLASH_ID, TEST_ID),
        ("mrv1-rust-ram-2", "mrv1-rust-flash-2", "mrv1-rust-test-2")
    );

    for id in [RAM_ID_V3, FLASH_ID_V3] {
        let mut rig = Rig::new(id);
        let welcome = rig.hello();
        assert_eq!(welcome["protocol"], 1);
        assert_eq!(welcome["firmware"], id);
        assert_eq!(
            welcome["capabilities"],
            json!(["keyTap", "mouseClick", "pointClick", "status", "heldState"])
        );
        assert_eq!(
            welcome["limits"],
            json!({
                "maxActions": 64,
                "maxRunMs": 120000,
                "maxHoldMs": 30000,
                "maxPatterns": 20,
                "stateLeaseMs": 450,
            })
        );
    }

    let mut diag = Rig::new(TEST_ID_V3);
    let welcome = diag.hello();
    assert_eq!(welcome["capabilities"], json!(["status"]));
    let grant = diag.offer(1, vec![(44 << 8) | 50], vec![], None);
    diag.send(ARM, 0, grant);
    assert!(!diag.board.granted());
    assert!(diag
        .send_action(
            1,
            &token(1),
            json!({"kind":"keyTap","key":"Space","holdMs":50}),
            diag.now,
        )
        .is_none());

    for id in [RAM_ID, FLASH_ID] {
        let mut v2 = Rig::new(id);
        let welcome = v2.hello();
        assert_eq!(
            welcome["capabilities"],
            json!(["keyTap", "mouseClick", "pointClick", "status"])
        );
        assert!(welcome.get("limits").is_none());
    }
    let mut v2_diag = Rig::new(TEST_ID);
    assert_eq!(v2_diag.hello()["capabilities"], json!(["status"]));

    for (limit, patterns, duration) in [
        (1, vec![], Some(30_000)),
        (6, vec![], None),
        (1, vec![state(&[79], 0).encode().to_string()], None),
    ] {
        let mut v2 = Rig::new(RAM_ID);
        let grant = v2.offer(limit, vec![(44 << 8) | 50], patterns, duration);
        v2.send(ARM, 0, grant);
        assert!(!v2.board.granted());
    }
    let mut v2 = Rig::new(FLASH_ID);
    v2.arm(5, vec![(44 << 8) | 50], vec![], None);
    v2.keep(1, &token(1), None);
    assert!(!v2.board.granted());
}

#[test]
fn v3_arm_duration_payload_and_freshness_bounds() {
    for duration in [None, Some(1_000), Some(120_000)] {
        let mut rig = Rig::new(RAM_ID_V3);
        rig.arm(1, vec![(44 << 8) | 50], vec![], duration);
        assert!(rig.board.granted());
    }
    for duration in [0, 999, 120_001] {
        let mut rig = Rig::new(RAM_ID_V3);
        let grant = rig.offer(1, vec![(44 << 8) | 50], vec![], Some(duration));
        rig.send(ARM, 0, grant);
        assert!(!rig.board.granted(), "{duration}");
    }
    for limit in [0, 65] {
        let mut rig = Rig::new(RAM_ID_V3);
        let grant = rig.offer(limit, vec![(44 << 8) | 50], vec![], None);
        rig.send(ARM, 0, grant);
        assert!(!rig.board.granted(), "{limit}");
    }

    let mut rig = Rig::new(RAM_ID_V3);
    let grant = rig.offer(1, vec![(44 << 8) | 50], vec![], None);
    rig.now += 499;
    rig.send(ARM, 0, grant.clone());
    assert!(rig.board.granted());
    let mut rig = Rig::new(RAM_ID_V3);
    let grant = rig.offer(1, vec![(44 << 8) | 50], vec![], None);
    rig.now += 500;
    rig.send(ARM, 0, grant);
    assert!(!rig.board.granted());

    let patterns: Vec<String> = (0..20)
        .map(|i| {
            Stroke {
                usages: [79 + (i % 4) as u8, 27, 0, 0, 0, 0],
                anchors: 1,
                hold: 30 + i as u16,
                tail: 10,
                ..Default::default()
            }
            .encode()
            .to_string()
        })
        .collect();
    let allowed = vec![
        (4 << 8) | 40,
        (5 << 8) | 50,
        (6 << 8) | 60,
        (7 << 8) | 70,
    ];
    let mut rig = Rig::new(RAM_ID_V3);
    let grant = rig.offer(64, allowed.clone(), patterns.clone(), Some(120_000));
    assert!(frame(ARM, 0, &grant).len() <= MAX_FRAME);
    rig.send(ARM, 0, grant);
    assert!(rig.board.granted());

    let mut rig = Rig::new(RAM_ID_V3);
    let grant = rig.offer(64, vec![], patterns.clone(), None);
    assert!(frame(ARM, 0, &grant).len() <= MAX_FRAME);
    rig.send(ARM, 0, grant);
    assert!(rig.board.granted());

    let mut too_many = patterns.clone();
    too_many.push(state(&[79], 0).encode().to_string());
    let mut rig = Rig::new(RAM_ID_V3);
    let grant = rig.offer(64, vec![], too_many, None);
    rig.send(ARM, 0, grant);
    assert!(!rig.board.granted());

    let mut too_many_allowed = allowed.clone();
    too_many_allowed.push((8 << 8) | 80);
    let mut rig = Rig::new(RAM_ID_V3);
    let grant = rig.offer(64, too_many_allowed, patterns, None);
    rig.send(ARM, 0, grant);
    assert!(!rig.board.granted());

    let empties: Vec<String> = (0..20)
        .map(|_| state(&[], 0).encode().to_string())
        .collect();
    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(2, vec![], empties, Some(120_000));
    for (seq, slot) in [(1u16, 0u8), (2, 19)] {
        let issued = rig.wall();
        let request = rig.stroke_request(seq, &token(u64::from(seq)), slot, issued, issued + 500);
        assert_eq!(
            rig.send(ACTION, seq, request),
            Some(Instruction::Start(state(&[], 0)))
        );
        rig.board.released(rig.now, &mut rig.tx);
        assert_eq!(decode(rig.tx.bytes()).unwrap().0, ACK);
        assert!(!rig.board.held());
    }
}

#[test]
fn v3_stroke_validation_and_overlay_compatibility() {
    let max = Stroke {
        usages: [79, 27, 0, 0, 0, 0],
        anchors: 1,
        lead: 1_500,
        hold: 27_000,
        tail: 1_500,
        ..Default::default()
    };
    assert_eq!(max.duration(), MAX_DOWN_MS_V3);
    assert!(max.valid_v3());
    assert_eq!(Stroke::decode_v3(&max.encode()), Some(max));
    assert!(!max.valid());
    assert!(Stroke::decode(&max.encode()).is_none());
    let too_long = Stroke {
        hold: 27_001,
        ..max
    };
    assert!(!too_long.valid_v3());
    assert!(Stroke::decode_v3(&too_long.encode()).is_none());

    let empty = state(&[], 0);
    assert!(empty.valid_v3());
    assert_eq!(empty.duration(), 0);
    assert_eq!(empty.budget(), 0);
    assert!(!empty.is_pointer());
    assert_eq!(Stroke::decode_v3(&empty.encode()), Some(empty));
    assert!(!empty.valid());
    let held = state(&[79], 1);
    assert!(held.valid_v3());
    assert_eq!(held.duration(), 0);
    assert_eq!(held.budget(), 0);
    assert!(held.is_pointer());
    let held_key = state(&[79], 0);
    assert!(!held_key.is_pointer());
    let invalid_state = Stroke {
        hold: 100,
        ..held_key
    };
    assert_eq!(invalid_state.duration(), 0);
    assert_eq!(invalid_state.budget(), 0);
    let full = state(&[79, 82, 29, 27, 6, 25], 16);
    assert!(full.valid_v3());
    assert_eq!(Stroke::decode_v3(&full.encode()), Some(full));

    for invalid in [
        state(&[79, 79], 0),
        state(&[79, 0, 27], 0),
        state(&[225], 0),
        state(&[79], 3),
        state(&[79], 32),
        Stroke {
            hold: 30,
            ..held
        },
        Stroke {
            anchors: 1,
            ..held
        },
        Stroke {
            lead: 1,
            ..held
        },
        Stroke {
            tail: 1,
            ..held
        },
        Stroke {
            twice: true,
            ..held
        },
        Stroke {
            wheel: 1,
            ..held
        },
    ] {
        assert!(!invalid.valid_v3(), "{invalid:?}");
        assert!(Stroke::decode_v3(&invalid.encode()).is_none());
    }

    let second = tap(27, 50);
    assert!(second.compatible_with_held(&held));
    assert!(!tap(79, 50).compatible_with_held(&held));
    assert!(!Stroke {
        usages: [225, 0, 0, 0, 0, 0],
        hold: 30,
        ..Default::default()
    }
    .compatible_with_held(&held));
    let five_more = Stroke {
        usages: [82, 29, 27, 6, 25, 0],
        hold: 50,
        ..Default::default()
    };
    assert!(five_more.compatible_with_held(&held));
    assert!(!five_more.compatible_with_held(&state(&[79, 80], 0)));
    assert!(!Stroke {
        motion: SEEK,
        button: 1,
        hold: 50,
        ..Default::default()
    }
    .compatible_with_held(&held));
    assert!(second.compatible_with_held(&state(&[82], 2)));
    assert!(!Stroke {
        motion: SEEK,
        button: 0,
        hold: 50,
        ..Default::default()
    }
    .compatible_with_held(&state(&[82], 2)));
    let replacement = state(&[79, 27], 2);
    assert!(replacement.compatible_with_held(&held));
    assert!(replacement.compatible_with_held(&full));
    assert!(!second.compatible_with_held(&Stroke::default()));
    assert!(Stroke {
        usages: [225, 0, 0, 0, 0, 0],
        hold: 30,
        ..Default::default()
    }
    .compatible_with_held(&empty));
}

#[test]
fn v3_state_ack_and_independent_leases() {
    let patterns = vec![state(&[79], 0).encode().to_string()];
    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(5, vec![], patterns.clone(), Some(120_000));
    let start = rig.now;
    let issued = rig.wall();
    let request = rig.stroke_request(1, &token(1), 0, issued, issued + 500);
    assert_eq!(
        rig.send(ACTION, 1, request),
        Some(Instruction::Start(state(&[79], 0)))
    );
    assert!(rig.tx.bytes().is_empty());
    rig.board.released(start, &mut rig.tx);
    let (kind, seq, ack) = decode(rig.tx.bytes()).unwrap();
    assert_eq!((kind, seq), (ACK, 1));
    assert_eq!(ack["token"], token(1));
    assert!(rig.board.held());
    assert_eq!(rig.board.held_state(), Some(state(&[79], 0)));

    rig.now = start + 239;
    rig.beat();
    rig.now = start + 449;
    rig.beat();
    rig.keep(1, &token(1), None);
    assert!(rig.board.granted() && rig.board.held());
    rig.now = start + 800;
    rig.beat();
    rig.now = start + 899;
    rig.board.tick(rig.now);
    assert!(!rig.board.granted() && !rig.board.held());

    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(5, vec![], patterns.clone(), Some(120_000));
    let start = rig.now;
    let issued = rig.wall();
    let request = rig.stroke_request(1, &token(1), 0, issued, issued + 500);
    assert!(rig.send(ACTION, 1, request).is_some());
    rig.board.released(start, &mut rig.tx);
    for step in 1..=4 {
        rig.now = start + step * 100;
        rig.beat();
    }
    rig.now = start + 449;
    rig.board.tick(rig.now);
    assert!(rig.board.granted() && rig.board.held());
    rig.now = start + 450;
    rig.board.tick(rig.now);
    assert!(!rig.board.granted() && !rig.board.held());

    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(5, vec![], patterns, Some(120_000));
    let start = rig.now;
    let issued = rig.wall();
    let request = rig.stroke_request(1, &token(1), 0, issued, issued + 500);
    assert!(rig.send(ACTION, 1, request).is_some());
    rig.board.released(start, &mut rig.tx);
    rig.now = start + 100;
    rig.keep(1, &token(1), None);
    rig.now = start + 200;
    rig.keep(2, &token(1), None);
    rig.now = start + 239;
    rig.board.tick(rig.now);
    assert!(rig.board.granted());
    rig.now = start + 240;
    rig.board.tick(rig.now);
    assert!(!rig.board.granted() && !rig.board.held());

    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(
        5,
        vec![],
        vec![state(&[79], 0).encode().to_string()],
        Some(120_000),
    );
    let start = rig.now;
    let issued = rig.wall();
    let request = rig.stroke_request(1, &token(1), 0, issued, issued + 600);
    assert!(rig.send(ACTION, 1, request).is_some());
    for step in 1..=4u64 {
        rig.now = start + step * 100;
        rig.beat();
    }
    assert!(rig.board.pending() && !rig.board.held());
    let ack_at = start + 400;
    rig.board.released(ack_at, &mut rig.tx);
    assert_eq!(decode(rig.tx.bytes()).unwrap().0, ACK);
    for step in 5..=8u64 {
        rig.now = start + step * 100;
        rig.beat();
    }
    rig.now = ack_at + 449;
    rig.board.tick(rig.now);
    assert!(rig.board.granted() && rig.board.held());
    rig.now = ack_at + 450;
    rig.board.tick(rig.now);
    assert!(!rig.board.granted() && !rig.board.held());
}

#[test]
fn v3_stop_and_hello_release_committed_state() {
    let patterns = vec![state(&[79], 0).encode().to_string()];
    for switch in [false, true] {
        let mut rig = Rig::new(RAM_ID_V3);
        rig.arm(5, vec![], patterns.clone(), Some(120_000));
        let issued = rig.wall();
        let request = rig.stroke_request(1, &token(1), 0, issued, issued + 500);
        assert!(rig.send(ACTION, 1, request).is_some());
        rig.board.released(rig.now, &mut rig.tx);
        assert!(rig.board.held());
        if switch {
            rig.hello();
        } else {
            rig.send(STOP, 0, json!({}));
        }
        assert!(!rig.board.held());
        assert!(!rig.board.granted());
        assert!(!rig.board.pending());
    }
}

#[test]
fn v3_keep_state_rejects_bad_sequences_and_resets_on_state_commit() {
    let patterns = vec![
        state(&[79], 0).encode().to_string(),
        state(&[27], 0).encode().to_string(),
    ];
    let commit = |rig: &mut Rig, slot: u8, seq: u16, token: &str, at: u64| {
        rig.now = at;
        let issued = rig.wall();
        let request = rig.stroke_request(seq, token, slot, issued, issued + 500);
        assert!(rig.send(ACTION, seq, request).is_some());
        rig.board.released(at, &mut rig.tx);
        assert_eq!(decode(rig.tx.bytes()).unwrap().0, ACK);
    };

    for case in 0..9 {
        let mut rig = Rig::new(RAM_ID_V3);
        rig.arm(10, vec![], patterns.clone(), Some(120_000));
        let start = rig.now;
        commit(&mut rig, 0, 1, &token(1), start);
        rig.now = start + 100;
        match case {
            0 => {
                let issued = rig.wall();
                rig.send(
                    KEEP_STATE,
                    1,
                    json!({"protocol":2,"session":SESSION,"token":token(1),"issuedAt":issued}),
                );
            }
            1 => {
                let issued = rig.wall();
                rig.send(
                    KEEP_STATE,
                    1,
                    json!({"protocol":1,"session":"bad","token":token(1),"issuedAt":issued}),
                );
            }
            2 => rig.keep(1, &token(2), None),
            3 => rig.keep(1, &token(1), Some(rig.wall() - 76)),
            4 => rig.keep(1, &token(1), Some(rig.wall() + 76)),
            5 => rig.keep(0, &token(1), None),
            6 => rig.keep(2, &token(1), None),
            7 => {
                let issued = rig.wall();
                rig.send(
                    KEEP_STATE,
                    1,
                    json!({"protocol":1,"session":SESSION,"token":token(1),"issuedAt":issued,"x":1}),
                );
            }
            _ => {
                rig.send(
                    KEEP_STATE,
                    1,
                    json!({"protocol":1,"session":SESSION,"token":token(1)}),
                );
            }
        }
        assert!(!rig.board.granted() && !rig.board.held(), "case {case}");
    }

    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(10, vec![], patterns.clone(), Some(120_000));
    rig.keep(1, &token(1), None);
    assert!(!rig.board.granted());

    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(10, vec![], patterns.clone(), Some(120_000));
    let start = rig.now;
    commit(&mut rig, 0, 1, &token(1), start);
    rig.now = start + 100;
    rig.keep(1, &token(1), Some(rig.wall() - 75));
    assert!(rig.board.granted());
    rig.now = start + 200;
    rig.keep(2, &token(1), Some(rig.wall() + 75));
    assert!(rig.board.granted());
    rig.keep(2, &token(1), None);
    assert!(!rig.board.granted());

    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(10, vec![], patterns.clone(), Some(120_000));
    let start = rig.now;
    commit(&mut rig, 0, 1, &token(1), start);
    commit(&mut rig, 1, 2, &token(2), start + 100);
    rig.now = start + 150;
    rig.keep(1, &token(1), None);
    assert!(!rig.board.granted());

    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(10, vec![], patterns.clone(), Some(120_000));
    let start = rig.now;
    commit(&mut rig, 0, 1, &token(1), start);
    commit(&mut rig, 1, 2, &token(2), start + 100);
    rig.now = start + 150;
    rig.keep(1, &token(2), None);
    assert!(rig.board.granted());
    rig.now = start + 200;
    rig.keep(2, &token(2), None);
    assert!(rig.board.granted());
}

#[test]
fn v3_continuous_hold_never_resets_and_releases_at_thirty_seconds() {
    let right = state(&[79], 0);
    let patterns = vec![
        right.encode().to_string(),
        tap(27, 60).encode().to_string(),
        state(&[], 0).encode().to_string(),
    ];
    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(64, vec![], patterns, Some(120_000));
    let start = rig.now;
    let issued = rig.wall();
    let request = rig.stroke_request(1, &token(1), 0, issued, issued + 500);
    assert!(rig.send(ACTION, 1, request).is_some());
    rig.board.released(start, &mut rig.tx);
    assert_eq!(decode(rig.tx.bytes()).unwrap().0, ACK);

    let mut keep_seq = 0u16;
    let mut current_token = token(1);
    for step in 1..=299u64 {
        let elapsed = step * 100;
        rig.now = start + elapsed;
        if elapsed != 10_000 && elapsed != 15_000 {
            rig.beat();
            keep_seq += 1;
            rig.keep(keep_seq, &current_token, None);
        } else if elapsed == 10_000 {
            rig.beat();
            let issued = rig.wall();
            let request = rig.stroke_request(2, &token(2), 0, issued, issued + 500);
            assert!(rig.send(ACTION, 2, request).is_some());
            rig.board.released(rig.now, &mut rig.tx);
            assert_eq!(decode(rig.tx.bytes()).unwrap().0, ACK);
            current_token = token(2);
            keep_seq = 0;
        } else {
            rig.beat();
            let issued = rig.wall();
            let request = rig.stroke_request(3, &token(3), 1, issued, issued + 600);
            assert!(rig.send(ACTION, 3, request).is_some());
            rig.board.released(rig.now, &mut rig.tx);
            assert_eq!(decode(rig.tx.bytes()).unwrap().0, ACK);
            keep_seq += 1;
            rig.keep(keep_seq, &current_token, None);
        }
        assert!(rig.board.granted() && rig.board.held(), "elapsed {elapsed}");
    }
    rig.now = start + 29_999;
    rig.board.tick(rig.now);
    assert!(rig.board.granted() && rig.board.held());
    rig.now = start + 30_000;
    rig.board.tick(rig.now);
    assert!(!rig.board.granted() && !rig.board.held());

    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(
        10,
        vec![],
        vec![right.encode().to_string(), state(&[], 0).encode().to_string()],
        Some(120_000),
    );
    let start = rig.now;
    let issued = rig.wall();
    let request = rig.stroke_request(1, &token(1), 0, issued, issued + 500);
    assert!(rig.send(ACTION, 1, request).is_some());
    rig.board.released(start, &mut rig.tx);
    rig.now = start + 100;
    rig.beat();
    let issued = rig.wall();
    let request = rig.stroke_request(2, &token(2), 1, issued, issued + 500);
    assert!(rig.send(ACTION, 2, request).is_some());
    rig.board.released(start + 100, &mut rig.tx);
    let (kind, _, ack) = decode(rig.tx.bytes()).unwrap();
    assert_eq!((kind, ack["token"].as_str()), (ACK, Some(token(2).as_str())));
    assert!(!rig.board.held());
    for step in 3..=10u64 {
        rig.now = start + step * 100;
        rig.beat();
    }
    rig.now = start + 1_000;
    rig.board.tick(rig.now);
    assert!(rig.board.granted());
}

#[test]
fn v3_overlay_ack_does_not_reset_state_or_lease_token() {
    let patterns = vec![
        state(&[79], 1).encode().to_string(),
        tap(27, 60).encode().to_string(),
        tap(79, 50).encode().to_string(),
    ];
    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(10, vec![], patterns.clone(), Some(120_000));
    let start = rig.now;
    let issued = rig.wall();
    let request = rig.stroke_request(1, &token(1), 0, issued, issued + 500);
    assert!(rig.send(ACTION, 1, request).is_some());
    rig.board.released(start, &mut rig.tx);
    assert_eq!(decode(rig.tx.bytes()).unwrap().0, ACK);

    let incompatible = rig.stroke_request(2, &token(2), 2, issued, issued + 500);
    assert!(rig.send(ACTION, 2, incompatible).is_none());
    let (kind, _, nack) = decode(rig.tx.bytes()).unwrap();
    assert_eq!(kind, NACK);
    assert_eq!(nack["reason"], "incompatible");
    assert!(!rig.board.granted() && !rig.board.held());

    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(10, vec![], patterns.clone(), Some(120_000));
    let start = rig.now;
    let issued = rig.wall();
    let request = rig.stroke_request(1, &token(1), 0, issued, issued + 500);
    assert!(rig.send(ACTION, 1, request).is_some());
    rig.board.released(start, &mut rig.tx);
    rig.now = start + 20;
    rig.beat();
    let issued = rig.wall();
    let request = rig.stroke_request(2, &token(2), 1, issued, issued + 600);
    assert!(rig.send(ACTION, 2, request).is_some());
    assert!(rig.tx.bytes().is_empty());
    assert!(rig.board.held());
    rig.board.released(start + 60, &mut rig.tx);
    assert_eq!(decode(rig.tx.bytes()).unwrap().0, ACK);
    assert_eq!(rig.board.held_state(), Some(state(&[79], 1)));
    rig.now = start + 100;
    rig.beat();
    rig.keep(1, &token(1), None);
    assert!(rig.board.granted());
}

#[test]
fn v3_reuses_quota_through_sixty_four_and_deduplicates_tokens() {
    let allowed = vec![(44 << 8) | 50];
    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(64, allowed.clone(), vec![], Some(120_000));
    let start = rig.now;
    for i in 1..=64u64 {
        let at = start + (i - 1) * 100;
        rig.now = at;
        if i > 1 {
            rig.beat();
        }
        let issued = rig.wall();
        let request = rig.request(
            i as u16,
            &token(i),
            json!({"kind":"keyTap","key":"Space","holdMs":50}),
            issued,
            issued + 1_000,
        );
        assert_eq!(
            rig.send(ACTION, i as u16, request),
            Some(Instruction::Start(tap(44, 50))),
            "action {i}"
        );
        assert!(rig.tx.bytes().is_empty());
        rig.board.released(at + 20, &mut rig.tx);
        assert_eq!(decode(rig.tx.bytes()).unwrap().0, ACK);
    }
    let at = start + 6_400;
    rig.now = at;
    rig.beat();
    let issued = rig.wall();
    let request = rig.request(
        65,
        &token(65),
        json!({"kind":"keyTap","key":"Space","holdMs":50}),
        issued,
        issued + 1_000,
    );
    assert!(rig.send(ACTION, 65, request).is_none());
    assert_eq!(decode(rig.tx.bytes()).unwrap().2["reason"], "sequence_error");
    assert!(!rig.board.granted());

    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(64, allowed, vec![], Some(120_000));
    let start = rig.now;
    let issued = rig.wall();
    let request = rig.request(
        1,
        &token(1),
        json!({"kind":"keyTap","key":"Space","holdMs":50}),
        issued,
        issued + 1_000,
    );
    assert!(rig.send(ACTION, 1, request).is_some());
    rig.board.released(start + 60, &mut rig.tx);
    rig.now = start + 100;
    rig.beat();
    let issued = rig.wall();
    let request = rig.request(
        2,
        &token(1),
        json!({"kind":"keyTap","key":"Space","holdMs":50}),
        issued,
        issued + 1_000,
    );
    assert!(rig.send(ACTION, 2, request).is_none());
    assert_eq!(decode(rig.tx.bytes()).unwrap().2["reason"], "replayed_token");
    assert!(!rig.board.granted());

    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(3, vec![(44 << 8) | 50], vec![], Some(120_000));
    let start = rig.now;
    let low = format!("{:032x}", 1u128);
    let high = format!("{:032x}", (1u128 << 127) | 1);
    for (seq, value) in [(1u16, low.as_str()), (2, high.as_str())] {
        rig.now = start + u64::from(seq - 1) * 60;
        if seq > 1 {
            rig.beat();
        }
        let issued = rig.wall();
        let request = rig.request(
            seq,
            value,
            json!({"kind":"keyTap","key":"Space","holdMs":50}),
            issued,
            issued + 1_000,
        );
        assert!(rig.send(ACTION, seq, request).is_some());
        rig.board.released(rig.now + 20, &mut rig.tx);
        assert_eq!(decode(rig.tx.bytes()).unwrap().0, ACK);
    }
    rig.now = start + 120;
    rig.beat();
    let issued = rig.wall();
    let request = rig.request(
        3,
        &low,
        json!({"kind":"keyTap","key":"Space","holdMs":50}),
        issued,
        issued + 1_000,
    );
    assert!(rig.send(ACTION, 3, request).is_none());
    assert_eq!(decode(rig.tx.bytes()).unwrap().2["reason"], "replayed_token");
}

#[test]
fn v3_run_duration_and_request_deadline_boundaries() {
    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(5, vec![(44 << 8) | 50], vec![], None);
    let start = rig.now;
    for step in 1..=299u64 {
        rig.now = start + step * 100;
        rig.beat();
    }
    rig.now = start + 29_999;
    rig.board.tick(rig.now);
    assert!(rig.board.granted());
    rig.now = start + 30_000;
    rig.board.tick(rig.now);
    assert!(!rig.board.granted());

    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(5, vec![(44 << 8) | 50], vec![], Some(1_000));
    let start = rig.now;
    for step in 1..=9u64 {
        rig.now = start + step * 100;
        rig.beat();
    }
    rig.now = start + 999;
    rig.board.tick(rig.now);
    assert!(rig.board.granted());
    rig.now = start + 1_000;
    rig.board.tick(rig.now);
    assert!(!rig.board.granted());

    for issued_at in [-75i64, 75] {
        let mut rig = Rig::new(RAM_ID_V3);
        rig.arm(10, vec![(44 << 8) | 50], vec![], Some(120_000));
        let target = rig.arm_at + 1_000;
        rig.beat_to(target);
        let issued = (rig.wall() as i64 + issued_at) as u64;
        let request = rig.request(
            1,
            &token(1),
            json!({"kind":"keyTap","key":"Space","holdMs":50}),
            issued,
            issued + 1_000,
        );
        assert!(rig.send(ACTION, 1, request).is_some(), "{issued_at}");
    }
    for issued_at in [-76i64, 76] {
        let mut rig = Rig::new(RAM_ID_V3);
        rig.arm(10, vec![(44 << 8) | 50], vec![], Some(120_000));
        let target = rig.arm_at + 1_000;
        rig.beat_to(target);
        let issued = (rig.wall() as i64 + issued_at) as u64;
        let request = rig.request(
            1,
            &token(1),
            json!({"kind":"keyTap","key":"Space","holdMs":50}),
            issued,
            issued + 1_000,
        );
        assert!(rig.send(ACTION, 1, request).is_none(), "{issued_at}");
        assert!(!rig.board.granted());
    }

    for (not_after, ok) in [(50, false), (51, true), (2_000, true), (2_001, false)] {
        let mut rig = Rig::new(RAM_ID_V3);
        rig.arm(10, vec![(44 << 8) | 50], vec![], Some(120_000));
        let target = rig.arm_at + 1_000;
        rig.beat_to(target);
        let issued = rig.wall();
        let request = rig.request(
            1,
            &token(1),
            json!({"kind":"keyTap","key":"Space","holdMs":50}),
            issued,
            issued + not_after,
        );
        assert_eq!(rig.send(ACTION, 1, request).is_some(), ok, "{not_after}");
    }

    let long = Stroke {
        usages: [79, 0, 0, 0, 0, 0],
        hold: 30_000,
        ..Default::default()
    };
    for (span, ok) in [(30_600, true), (30_601, false)] {
        let mut rig = Rig::new(RAM_ID_V3);
        rig.arm(
            5,
            vec![],
            vec![long.encode().to_string()],
            Some(120_000),
        );
        let target = rig.arm_at + 1_000;
        rig.beat_to(target);
        let issued = rig.wall();
        let request = rig.stroke_request(1, &token(1), 0, issued, issued + span);
        let result = rig.send(ACTION, 1, request);
        if ok {
            assert_eq!(result, Some(Instruction::Start(long)));
        } else {
            assert!(result.is_none());
        }
        if !ok {
            // The rejected case must have disarmed without starting playback.
            assert!(!rig.board.granted());
        }
    }

    let mut rig = Rig::new(RAM_ID_V3);
    rig.arm(
        5,
        vec![],
        vec![state(&[79], 0).encode().to_string()],
        Some(120_000),
    );
    let start = rig.now;
    let issued = rig.wall();
    let request = rig.stroke_request(1, &token(1), 0, issued, issued + 1);
    assert!(rig.send(ACTION, 1, request).is_some());
    rig.now = start + 1;
    rig.board.released(rig.now, &mut rig.tx);
    assert!(!rig.board.granted() && !rig.board.held());
    assert!(rig.tx.bytes().is_empty());
}

fn run_v3(action: Stroke, held: Stroke) -> Vec<Report> {
    let mut playback = Playback::start_v3(action, held, 0).unwrap();
    let mut reports = vec![];
    for ms in 0..=31_000 {
        let progress = playback.tick(ms, true, |report| {
            reports.push(report);
            true
        });
        if matches!(
            progress,
            Progress::Committed | Progress::Released | Progress::Cancelled
        ) {
            return reports;
        }
    }
    panic!("playback did not finish")
}

#[test]
fn v3_report_sequences_preserve_held_state_without_transient_release() {
    let right = state(&[79], 0);
    assert_eq!(
        run_v3(right, Stroke::default()),
        vec![Report::Keys([0, 0, 79, 0, 0, 0, 0, 0])]
    );
    let inserted = run_v3(tap(27, 60), right);
    assert_eq!(
        inserted,
        vec![
            Report::Keys([0, 0, 79, 27, 0, 0, 0, 0]),
            Report::Keys([0, 0, 79, 0, 0, 0, 0, 0]),
        ]
    );
    assert_eq!(
        run_v3(state(&[], 0), right),
        vec![Report::Keys([0; 8])]
    );
    assert_eq!(
        run_v3(state(&[44], 0), Stroke::default()),
        vec![Report::Keys([0, 0, 44, 0, 0, 0, 0, 0])]
    );
    let replaced = run_v3(state(&[27], 0), right);
    assert_eq!(replaced, vec![Report::Keys([0, 0, 27, 0, 0, 0, 0, 0])]);

    let held = state(&[79], 1);
    let committed = run_v3(held, Stroke::default());
    assert_eq!(
        committed,
        vec![
            Report::Keys([0, 0, 79, 0, 0, 0, 0, 0]),
            Report::Mouse([1, 0, 0, 0, 0]),
        ]
    );
    assert_eq!(
        run_v3(state(&[82, 27], 2), held),
        vec![
            Report::Keys([0, 0, 82, 27, 0, 0, 0, 0]),
            Report::Mouse([2, 0, 0, 0, 0]),
        ]
    );
    assert_eq!(
        run_v3(tap(27, 50), held),
        vec![
            Report::Keys([0, 0, 79, 27, 0, 0, 0, 0]),
            Report::Keys([0, 0, 79, 0, 0, 0, 0, 0]),
        ]
    );
    assert_eq!(
        run_v3(state(&[], 0), held),
        vec![Report::Keys([0; 8]), Report::Mouse([0; 5])]
    );

    let five = state(&[79, 82, 29, 27, 6], 0);
    let six = run_v3(tap(25, 50), five);
    assert_eq!(six.len(), 2);
    assert_eq!(
        six[0],
        Report::Keys([0, 0, 79, 82, 29, 27, 6, 25])
    );
    assert_eq!(six[1], Report::Keys([0, 0, 79, 82, 29, 27, 6, 0]));
    assert!(Playback::start_v3(
        Stroke {
            usages: [44, 43, 0, 0, 0, 0],
            hold: 50,
            ..Default::default()
        },
        five,
        0
    )
    .is_none());
}

#[test]
fn v3_pointer_overlay_keeps_held_keys_and_uses_bounded_feedback() {
    let held = state(&[79], 0);
    let action = Stroke {
        motion: SEEK,
        button: 1,
        hold: 50,
        ..Default::default()
    };
    assert!(action.compatible_with_held(&held));
    let mut playback = Playback::start_v3(action, held, 0).unwrap();
    let mut reports = vec![];
    assert_eq!(
        playback.tick(0, true, |report| {
            reports.push(report);
            true
        }),
        Progress::Moved(0)
    );
    assert!(playback.nudge(1, 6, -5));
    assert_eq!(
        playback.tick(1, true, |report| {
            reports.push(report);
            true
        }),
        Progress::Moved(1)
    );
    assert!(playback.nudge(2, 0, 0));
    let mut progress = Progress::Busy;
    for ms in 2..100 {
        progress = playback.tick(ms, true, |report| {
            reports.push(report);
            true
        });
        if progress == Progress::Released {
            break;
        }
    }
    assert_eq!(progress, Progress::Released);
    assert_eq!(reports.first(), Some(&Report::Mouse([0, 6, 251, 0, 0])));
    assert!(reports.contains(&Report::Mouse([1, 0, 0, 0, 0])));
    assert_eq!(reports.last(), Some(&Report::Mouse([0; 5])));
    assert!(!reports.contains(&Report::Keys([0; 8])));
    assert!(!playback.nudge(3, 0, 0));
}

#[test]
fn v3_busy_commit_and_release_retry_keep_releasing() {
    let right = state(&[79], 0);
    let mut playback = Playback::start_v3(right, Stroke::default(), 0).unwrap();
    assert_eq!(
        playback.tick(0, true, |_| false),
        Progress::Busy
    );
    assert_eq!(
        playback.tick(24, true, |_| false),
        Progress::Busy
    );
    assert_eq!(
        playback.tick(24, true, |report| {
            assert_eq!(report, Report::Keys([0, 0, 79, 0, 0, 0, 0, 0]));
            true
        }),
        Progress::Committed
    );

    let mut playback = Playback::start_v3(right, Stroke::default(), 0).unwrap();
    assert_eq!(playback.tick(0, true, |_| false), Progress::Busy);
    assert_eq!(playback.tick(25, true, |_| false), Progress::Fault);

    let mut playback = Playback::start_v3(tap(27, 60), right, 0).unwrap();
    let mut attempts = vec![];
    assert_eq!(
        playback.tick(1, true, |_| true),
        Progress::Busy
    );
    assert!(attempts.is_empty());
    assert_eq!(
        playback.tick(2, true, |report| {
            attempts.push(report);
            true
        }),
        Progress::Busy
    );
    attempts.clear();
    assert_eq!(
        playback.tick(3, false, |report| {
            attempts.push(report);
            false
        }),
        Progress::Busy
    );
    assert_eq!(attempts, vec![Report::Keys([0; 8])]);
    attempts.clear();
    assert_eq!(
        playback.tick(28, false, |report| {
            attempts.push(report);
            false
        }),
        Progress::Fault
    );
    assert_eq!(attempts, vec![Report::Keys([0; 8])]);
}

#[test]
fn v3_partial_zero_reports_still_finish_release() {
    let held = state(&[79], 1);
    let mut playback = Playback::start_v3(tap(27, 60), held, 0).unwrap();
    assert_eq!(playback.tick(1, true, |_| true), Progress::Busy);
    assert_eq!(playback.tick(2, true, |_| true), Progress::Busy);

    let mut attempts = vec![];
    let mut call = 0;
    assert_eq!(
        playback.tick(3, false, |report| {
            attempts.push(report);
            call += 1;
            call == 1
        }),
        Progress::Busy
    );
    assert_eq!(
        attempts,
        vec![Report::Keys([0; 8]), Report::Mouse([0; 5])]
    );
    attempts.clear();
    assert_eq!(
        playback.tick(4, false, |report| {
            attempts.push(report);
            true
        }),
        Progress::Cancelled
    );
    assert_eq!(attempts, vec![Report::Mouse([0; 5])]);
}

#[test]
fn v3_playback_accepts_full_thirty_second_hold_and_rejects_more() {
    let long = Stroke {
        usages: [82, 0, 0, 0, 0, 0],
        hold: 30_000,
        ..Default::default()
    };
    let mut playback = Playback::start_v3(long, Stroke::default(), 0).unwrap();
    assert_eq!(playback.tick(0, true, |_| true), Progress::Busy);
    assert_eq!(playback.tick(0, true, |_| true), Progress::Busy);
    assert_eq!(playback.tick(30_000, true, |_| true), Progress::Busy);
    assert_eq!(playback.tick(30_000, true, |_| true), Progress::Released);
    assert!(Playback::start_v3(
        Stroke {
            hold: 30_001,
            ..long
        },
        Stroke::default(),
        0
    )
    .is_none());
}

struct Cdc {
    board: Board,
    rx: FrameReader,
    tx: Packet,
    now: u64,
    arm_at: u64,
    epoch: u64,
    beat: u16,
}

impl Cdc {
    fn new(id: &'static str) -> Self {
        let now = 2_000_000;
        Self {
            board: Board::new(id, 456),
            rx: FrameReader::new(),
            tx: Packet::new(),
            now,
            arm_at: now,
            epoch: now,
            beat: 0,
        }
    }
    fn flush(&mut self) {
        self.tx.clear();
    }
    fn feed(&mut self, bytes: &[u8], ms: u64) -> Vec<Instruction> {
        if !self.tx.bytes().is_empty() {
            return vec![];
        }
        self.now = ms;
        self.rx.begin_read();
        let mut commands = vec![];
        for &byte in bytes {
            match self.rx.push(byte, ms, &mut self.board, &mut self.tx) {
                None | Some(ReadEvent::Hello) => {}
                Some(ReadEvent::Stop) => {
                    self.board.disconnect();
                    self.tx.clear();
                    self.rx.reset();
                    break;
                }
                Some(ReadEvent::Command(command)) => commands.push(command),
            }
        }
        commands
    }
    fn arm(
        &mut self,
        limit: u8,
        allowed: Vec<u16>,
        patterns: Vec<String>,
        duration_ms: Option<u64>,
    ) {
        let hello = frame(
            HELLO,
            0,
            &json!({"protocol":1,"session":SESSION,"nonce":NONCE,
                "capabilities":["keyTap","mouseClick"]}),
        );
        assert!(self.feed(&hello, self.now).is_empty());
        let welcome = decode(self.tx.bytes()).unwrap().2;
        self.flush();
        let mut grant = json!({
            "protocol": 1,
            "session": SESSION,
            "nonce": NONCE,
            "device": welcome["device"],
            "issuedAt": self.now,
            "limit": limit,
            "allowed": allowed,
            "patterns": patterns,
        });
        if let Some(duration) = duration_ms {
            grant["durationMs"] = json!(duration);
        }
        assert!(self.feed(&frame(ARM, 0, &grant), self.now).is_empty());
        assert!(self.board.granted());
        assert_eq!(decode(self.tx.bytes()).unwrap().0, ARMED);
        self.flush();
        self.arm_at = self.now;
        self.epoch = self.now;
        self.beat = 0;
    }
    fn wall(&self) -> u64 {
        self.epoch
            .saturating_add(self.now.saturating_sub(self.arm_at))
    }
    fn action_frame(&self, seq: u16, token: &str, action: Value) -> Vec<u8> {
        let issued = self.wall();
        let request = json!({
            "protocol": 1,
            "session": SESSION,
            "seq": seq,
            "token": token,
            "issuedAt": issued,
            "notAfter": issued + 500,
            "action": action,
        });
        frame(ACTION, seq, &request)
    }
    fn keepalive_frame(&mut self, seq: u16) -> Vec<u8> {
        self.beat = seq;
        let issued = self.wall();
        frame(
            KEEPALIVE,
            seq,
            &json!({"protocol":1,"session":SESSION,"issuedAt":issued}),
        )
    }
    fn keepstate_frame(&self, seq: u16, token: &str) -> Vec<u8> {
        let issued = self.wall();
        frame(
            KEEP_STATE,
            seq,
            &json!({"protocol":1,"session":SESSION,"token":token,"issuedAt":issued}),
        )
    }
    fn commit_state(&mut self, seq: u16, token: &str, slot: u8) {
        let action = self.action_frame(seq, token, json!({"kind":"stroke","slot":slot}));
        assert_eq!(self.feed(&action, self.now).len(), 1);
        self.board.released(self.now, &mut self.tx);
        assert_eq!(decode(self.tx.bytes()).unwrap().0, ACK);
        self.flush();
    }
}

#[test]
fn cdc_coalesced_action_stop_and_split_stop_are_not_swallowed() {
    let stop = frame(STOP, 0, &json!({}));
    for split in [None, Some(1usize), Some(6), Some(stop.len() - 1)] {
        let mut cdc = Cdc::new(RAM_ID_V3);
        cdc.arm(5, vec![(44 << 8) | 50], vec![], Some(120_000));
        let start = cdc.now;
        let action = cdc.action_frame(
            1,
            &token(1),
            json!({"kind":"keyTap","key":"Space","holdMs":50}),
        );
        let mut batch = action.clone();
        let first = split.unwrap_or(stop.len());
        batch.extend_from_slice(&stop[..first]);
        assert_eq!(
            cdc.feed(&batch, start),
            vec![Instruction::Start(tap(44, 50))]
        );
        if first < stop.len() {
            assert!(cdc.board.connected() && cdc.board.pending());
            assert!(cdc.tx.bytes().is_empty());
            assert!(cdc.feed(&stop[first..], start + 1).is_empty());
        }
        assert!(!cdc.board.connected());
        assert!(!cdc.board.granted() && !cdc.board.pending());
        assert!(cdc.tx.bytes().is_empty());
    }
}

#[test]
fn cdc_same_read_second_request_stops_without_issuing_it() {
    let mut cdc = Cdc::new(RAM_ID_V3);
    cdc.arm(5, vec![(44 << 8) | 50], vec![], Some(120_000));
    let start = cdc.now;
    let first = cdc.action_frame(
        1,
        &token(1),
        json!({"kind":"keyTap","key":"Space","holdMs":50}),
    );
    let second = cdc.action_frame(
        2,
        &token(2),
        json!({"kind":"keyTap","key":"Space","holdMs":50}),
    );
    let mut batch = first.clone();
    batch.extend_from_slice(&second);
    assert_eq!(
        cdc.feed(&batch, start),
        vec![Instruction::Start(tap(44, 50))]
    );
    assert!(!cdc.board.connected());
    assert!(cdc.tx.bytes().is_empty());

    let mut cdc = Cdc::new(RAM_ID_V3);
    cdc.arm(5, vec![(44 << 8) | 50], vec![], Some(120_000));
    let start = cdc.now;
    let first = cdc.action_frame(
        1,
        &token(1),
        json!({"kind":"keyTap","key":"Space","holdMs":50}),
    );
    let second = cdc.action_frame(
        2,
        &token(2),
        json!({"kind":"keyTap","key":"Space","holdMs":50}),
    );
    let mut batch = first;
    batch.extend_from_slice(&second[..10]);
    assert_eq!(
        cdc.feed(&batch, start),
        vec![Instruction::Start(tap(44, 50))]
    );
    assert!(cdc.board.connected() && cdc.board.pending());
    assert!(cdc.feed(&second[10..], start + 1).is_empty());
    assert!(!cdc.board.connected());
    assert!(cdc.tx.bytes().is_empty());
}

#[test]
fn cdc_split_trailing_keepalive_and_keepstate_remain_strict() {
    let patterns = vec![
        state(&[79], 0).encode().to_string(),
        tap(27, 60).encode().to_string(),
    ];
    let mut cdc = Cdc::new(RAM_ID_V3);
    cdc.arm(10, vec![], patterns, Some(120_000));
    let start = cdc.now;
    cdc.commit_state(1, &token(1), 0);

    let action = cdc.action_frame(2, &token(2), json!({"kind":"stroke","slot":1}));
    let beat = cdc.keepalive_frame(1);
    let mut first = action;
    first.extend_from_slice(&beat[..9]);
    assert_eq!(
        cdc.feed(&first, start),
        vec![Instruction::Start(tap(27, 60))]
    );
    assert!(cdc.board.granted() && cdc.board.pending());
    assert!(cdc.feed(&beat[9..], start + 1).is_empty());
    assert!(cdc.board.granted() && cdc.board.pending());

    let keep = cdc.keepstate_frame(1, &token(1));
    assert!(cdc.feed(&keep[..12], start + 2).is_empty());
    assert!(cdc.board.granted() && cdc.board.pending());
    assert!(cdc.feed(&keep[12..], start + 3).is_empty());
    assert!(cdc.board.granted() && cdc.board.pending() && cdc.board.held());
    assert!(cdc.tx.bytes().is_empty());
}

#[test]
fn cdc_trailing_keepalive_keepstate_are_strict_and_errors_do_not_recover() {
    let patterns = vec![
        state(&[79], 0).encode().to_string(),
        tap(27, 60).encode().to_string(),
    ];
    let mut cdc = Cdc::new(RAM_ID_V3);
    cdc.arm(10, vec![], patterns.clone(), Some(120_000));
    let start = cdc.now;
    cdc.commit_state(1, &token(1), 0);

    let action = cdc.action_frame(2, &token(2), json!({"kind":"stroke","slot":1}));
    let beat = cdc.keepalive_frame(1);
    let keep = cdc.keepstate_frame(1, &token(1));
    let mut batch = action;
    batch.extend_from_slice(&beat);
    batch.extend_from_slice(&keep);
    assert_eq!(
        cdc.feed(&batch, start),
        vec![Instruction::Start(tap(27, 60))]
    );
    assert!(cdc.board.granted() && cdc.board.pending() && cdc.board.held());
    assert!(cdc.tx.bytes().is_empty());

    let beat = cdc.keepalive_frame(2);
    let keep = cdc.keepstate_frame(2, &token(1));
    let mut batch = beat;
    batch.extend_from_slice(&keep);
    assert!(cdc.feed(&batch, start + 10).is_empty());
    assert!(cdc.board.granted());

    let duplicate = cdc.keepalive_frame(2);
    assert!(cdc.feed(&duplicate, start + 20).is_empty());
    assert!(!cdc.board.connected() && !cdc.board.granted());
    assert!(cdc.tx.bytes().is_empty());

    let mut cdc = Cdc::new(RAM_ID_V3);
    cdc.arm(10, vec![], patterns.clone(), Some(120_000));
    let start = cdc.now;
    cdc.commit_state(1, &token(1), 0);
    let action = cdc.action_frame(2, &token(2), json!({"kind":"stroke","slot":1}));
    let bad_keep = cdc.keepstate_frame(1, &token(2));
    let mut batch = action;
    batch.extend_from_slice(&bad_keep);
    assert_eq!(
        cdc.feed(&batch, start),
        vec![Instruction::Start(tap(27, 60))]
    );
    assert!(!cdc.board.connected());
    assert!(cdc.tx.bytes().is_empty());

    let mut cdc = Cdc::new(RAM_ID_V3);
    cdc.arm(10, vec![], patterns, Some(120_000));
    let start = cdc.now;
    let action = cdc.action_frame(1, &token(1), json!({"kind":"stroke","slot":1}));
    let bad_beat = cdc.keepalive_frame(2);
    let mut batch = action;
    batch.extend_from_slice(&bad_beat);
    assert_eq!(
        cdc.feed(&batch, start),
        vec![Instruction::Start(tap(27, 60))]
    );
    assert!(!cdc.board.connected());
    assert!(cdc.tx.bytes().is_empty());
}

#[test]
fn cdc_fragmented_hello_arm_and_errors_do_not_allow_recovery() {
    let mut cdc = Cdc::new(RAM_ID_V3);
    let hello = frame(
        HELLO,
        0,
        &json!({"protocol":1,"session":SESSION,"nonce":NONCE,
            "capabilities":["keyTap","mouseClick"]}),
    );
    assert!(cdc.feed(&hello[..10], cdc.now).is_empty());
    assert!(cdc.tx.bytes().is_empty());
    assert!(cdc.feed(&hello[10..], cdc.now).is_empty());
    let welcome = decode(cdc.tx.bytes()).unwrap().2;
    assert!(cdc.board.connected());
    cdc.flush();
    let grant = json!({
        "protocol": 1,
        "session": SESSION,
        "nonce": NONCE,
        "device": welcome["device"],
        "issuedAt": cdc.now,
        "limit": 5,
        "allowed": [(44 << 8) | 50],
        "patterns": [],
        "durationMs": 120000,
    });
    let arm = frame(ARM, 0, &grant);
    assert!(cdc.feed(&arm[..7], cdc.now).is_empty());
    assert!(cdc.tx.bytes().is_empty());
    assert!(cdc.feed(&arm[7..], cdc.now).is_empty());
    assert!(cdc.board.granted());
    assert_eq!(decode(cdc.tx.bytes()).unwrap().0, ARMED);

    let mut cdc = Cdc::new(RAM_ID_V3);
    cdc.arm(5, vec![(44 << 8) | 50], vec![], Some(120_000));
    let start = cdc.now;
    let bad_action = cdc.action_frame(
        1,
        &token(1),
        json!({"kind":"keyTap","key":"KeyW","holdMs":50}),
    );
    let hello = frame(
        HELLO,
        0,
        &json!({"protocol":1,"session":SESSION,"nonce":NONCE,
            "capabilities":["keyTap","mouseClick"]}),
    );
    let mut batch = bad_action;
    batch.extend_from_slice(&hello);
    assert!(cdc.feed(&batch, start).is_empty());
    assert!(!cdc.board.connected());
    assert!(cdc.tx.bytes().is_empty());

    let mut cdc = Cdc::new(RAM_ID_V3);
    cdc.arm(5, vec![(44 << 8) | 50], vec![], Some(120_000));
    let start = cdc.now;
    let mut corrupt = hello.clone();
    *corrupt.last_mut().unwrap() ^= 1;
    let mut batch = corrupt;
    batch.extend_from_slice(&hello);
    assert!(cdc.feed(&batch, start).is_empty());
    assert!(!cdc.board.connected());
    assert!(cdc.tx.bytes().is_empty());
}

#[test]
fn memory_layout_stays_bounded() {
    let board = core::mem::size_of::<Board>();
    let playback = core::mem::size_of::<Playback>();
    let packet = core::mem::size_of::<Packet>();
    let decoder = core::mem::size_of::<Decoder>();
    eprintln!(
        "board={board} playback={playback} packet={packet} decoder={decoder}"
    );
    assert!(board <= 2_048, "board={board}");
    assert!(playback <= 128, "playback={playback}");
    assert!(packet <= MAX_FRAME + 24);
    assert!(decoder <= MAX_FRAME + 24);
}
