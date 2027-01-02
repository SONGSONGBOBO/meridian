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
struct Rig {
    board: Board,
    tx: Packet,
    now: u64,
}
impl Rig {
    fn new() -> Self {
        Self {
            board: Board::new(RAM_ID, 123),
            tx: Packet::new(),
            now: 1,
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
    fn offer(&mut self) -> Value {
        self.send(HELLO,0,json!({"protocol":1,"session":SESSION,"nonce":NONCE,"capabilities":["keyTap","mouseClick"]}));
        let (kind, seq, p) = decode(self.tx.bytes()).unwrap();
        assert_eq!((kind, seq), (WELCOME, 0));
        assert_eq!(p["nonce"], NONCE);
        json!({"protocol":1,"session":SESSION,"nonce":NONCE,"device":p["device"],
            "limit":2,"issuedAt":10000,"allowed":[(44<<8)|50,(129<<8)|60]})
    }
    fn arm(&mut self) {
        let g = self.offer();
        self.send(ARM, 0, g);
        assert!(self.board.granted());
        assert_eq!(decode(self.tx.bytes()).unwrap().0, ARMED);
    }
}
fn req(seq: u16) -> Value {
    json!({"protocol":1,"session":SESSION,"seq":seq,"issuedAt":10000,
    "notAfter":11000,"token":format!("{seq:032x}"),"action":{"kind":"keyTap","key":"Space","holdMs":50}})
}

#[test]
fn golden_crc_stream_and_malformed() {
    assert_eq!(crc32(b"123456789"), 0xcbf43926);
    let mut d = Decoder::new();
    let p = frame(HELLO, 0, &json!({"n":1}));
    for i in 0..p.len() {
        let mut invalid = p.clone();
        invalid[i] ^= 1;
        assert!(decode(&invalid).is_none());
    }
    let noisy = [b"MRMRM".as_slice(), b"MRV1\x01\x01\x00\x00\xff\xff", &p].concat();
    assert_eq!(decode(&noisy).unwrap().2["n"], 1);
    for b in p.iter().take(11) {
        assert!(d.push(*b, 1).is_none())
    }
    for b in p.iter().skip(11) {
        assert!(d.push(*b, 180).is_none())
    }
    assert_eq!(
        p.into_iter().filter(|&b| d.push(b, 200).is_some()).count(),
        1
    );
}

#[test]
fn diagnostics_and_boot_are_passive() {
    for id in [TEST_ID, RAM_ID, FLASH_ID] {
        let mut r = Rig::new();
        r.board = Board::new(id, 2);
        assert_eq!(r.send(ACTION, 1, req(1)), None);
        assert!(!r.board.pending());
        let g = r.offer();
        if id == TEST_ID {
            assert_eq!(
                decode(r.tx.bytes()).unwrap().2["capabilities"],
                json!(["status"])
            );
            r.send(ARM, 0, g);
        }
        assert_eq!(r.send(ACTION, 1, req(1)), None);
        assert!(!r.board.granted());
    }
}
#[test]
fn valid_bounded_actions_ack_only_on_release() {
    let mut r = Rig::new();
    r.arm();
    assert_eq!(
        r.send(ACTION, 1, req(1)),
        Some(Instruction::Start(
            Tap {
                output: Output::Key(44),
                hold: 50
            }
            .into()
        ))
    );
    assert!(r.tx.bytes().is_empty());
    r.board.released(51, &mut r.tx);
    let a = decode(r.tx.bytes()).unwrap();
    assert_eq!((a.0, a.1), (ACK, 1));
    assert_eq!(a.2["token"], req(1)["token"]);
    assert!(a.2.get("reason").is_none());
    r.now = 60;
    let mut b = req(2);
    b["action"] = json!({"kind":"mouseClick","button":"left","holdMs":60});
    assert_eq!(
        r.send(ACTION, 2, b),
        Some(Instruction::Start(
            Tap {
                output: Output::Button(1),
                hold: 60
            }
            .into()
        ))
    );
    r.board.released(120, &mut r.tx);
    r.now = 121;
    assert!(r.send(ACTION, 3, req(3)).is_none());
    assert!(!r.board.granted());
}
#[test]
fn limits_and_unsafe_actions_end_the_grant() {
    let cases = [
        ("action", json!({"kind":"keyTap","key":"KeyW","holdMs":50})),
        ("action", json!({"kind":"keyTap","key":"Space","holdMs":51})),
        (
            "action",
            json!({"kind":"keyTap","key":"Space","holdMs":50,"x":7}),
        ),
        (
            "action",
            json!({"kind":"pointClick","button":"left","holdMs":60}),
        ),
        ("seq", json!(2)),
        ("session", json!("no")),
        ("notAfter", json!(10049)),
        ("issuedAt", json!(9900)),
        ("issuedAt", json!(10101)),
        ("notAfter", json!(13000)),
        ("token", json!("XYZ")),
        ("script", json!("x")),
    ];
    for (name, value) in cases {
        let mut r = Rig::new();
        r.arm();
        let mut q = req(1);
        q[name] = value;
        assert!(r.send(ACTION, 1, q.clone()).is_none(), "{q}");
        assert!(!r.board.granted(), "{q}");
    }
}
#[test]
fn token_reuse_and_unreleased_key_are_rejected() {
    for release in [true, false] {
        let mut r = Rig::new();
        r.arm();
        r.send(ACTION, 1, req(1)).unwrap();
        let mut again = req(2);
        if release {
            r.board.released(51, &mut r.tx);
            again["token"] = req(1)["token"].clone();
        }
        r.now = 52;
        assert!(r.send(ACTION, 2, again).is_none());
        assert!(!r.board.pending());
        let a = decode(r.tx.bytes()).unwrap();
        assert_eq!(a.0, NACK);
        assert_eq!(
            a.2["reason"],
            if release {
                "replayed_token"
            } else {
                "sequence_error"
            }
        );
    }
}
#[test]
fn stop_timeout_reset_release_without_ack() {
    for reason in 0..4 {
        let mut r = Rig::new();
        r.arm();
        r.send(ACTION, 1, req(1)).unwrap();
        match reason {
            0 => r.board.tick(1 + LEASE_MS),
            1 => {
                r.send(STOP, 0, json!({}));
            }
            2 => r.board.disconnect(),
            _ => {
                r.send(
                    KEEPALIVE,
                    2,
                    json!({"protocol":1,"issuedAt":10001,"session":SESSION}),
                );
            }
        }
        assert!(!r.board.pending() && !r.board.granted());
        r.board.released(355, &mut r.tx);
        assert!(r.tx.bytes().is_empty());
    }
}
#[test]
fn stale_or_replayed_grant_not_renewable() {
    let mut r = Rig::new();
    let g = r.offer();
    let newer = r.offer();
    assert_ne!(g["device"], newer["device"]);
    r.send(ARM, 0, g);
    assert!(!r.board.granted());
    let g = r.offer();
    r.now += 501;
    r.send(ARM, 0, g);
    assert!(!r.board.granted());
    r.arm();
    for i in 1..300 {
        r.now += 100;
        r.send(
            KEEPALIVE,
            i,
            json!({"protocol":1,"session":SESSION,"issuedAt":10000+u64::from(i)*100}),
        );
        assert!(r.board.granted());
    }
    r.board.tick(r.now + 100);
    assert!(!r.board.granted());
}
#[test]
fn all_wire_codes_are_closed_and_unambiguous() {
    assert_eq!(
        (0..=u16::MAX).filter(|x| Tap::valid_code(*x)).count(),
        (KEYS.len() + BUTTONS.len()) * 171
    );
    assert!(Tap::parse("keyTap", Some("Escape"), None, 40).is_none());
    assert!(Tap::parse("mouseClick", None, Some("left"), 201).is_none());
}

#[test]
fn long_press_requires_ongoing_lease_and_exact_slot() {
    let mut r = Rig::new();
    let s = Stroke {
        usages: [79, 27, 0, 0, 0, 0],
        anchors: 1,
        lead: 100,
        hold: 1000,
        tail: 1900 / 2,
        ..Default::default()
    };
    for case in 0..4 {
        let mut g = r.offer();
        g["allowed"] = json!([]);
        g["patterns"] = json!(vec![s.encode().to_string(); MAX_STROKES]);
        assert!(frame(ARM, 0, &g).len() <= MAX_FRAME);
        r.send(ARM, 0, g);
        assert!(r.board.granted());
        let mut a = req(1);
        a["action"] = json!({"kind":"stroke","slot":if case==1{20}else{19}});
        if case != 2 {
            a["notAfter"] = json!(12500);
        }
        let result = r.send(ACTION, 1, a);
        if case == 1 || case == 2 {
            assert!(result.is_none());
            continue;
        }
        assert_eq!(result, Some(Instruction::Start(s)));
        if case == 0 {
            r.board.tick(r.now + 240);
            assert!(!r.board.pending());
            r.now += 300;
        } else {
            for ix in 1..=21 {
                r.now += 100;
                r.send(
                    KEEPALIVE,
                    ix,
                    json!({"protocol":1,"session":SESSION,"issuedAt":10000+100*u64::from(ix)}),
                );
                assert!(r.board.pending());
            }
            r.board.released(r.now, &mut r.tx);
            assert_eq!(decode(r.tx.bytes()).unwrap().0, ACK);
        }
    }
}
