use meridian_pico_wire::*;
fn run(s: Stroke, stop: u64) -> Vec<(u64, Report)> {
    let mut engine = Playback::start(s, 0).unwrap();
    let mut log = vec![];
    for n in 0..4500 {
        let progress = engine.tick(n, n < stop, |r| {
            log.push((n, r));
            true
        });
        if matches!(progress, Progress::Released | Progress::Cancelled) {
            return log;
        }
    }
    panic!("did not release")
}
fn sample() -> Stroke {
    Stroke {
        usages: [79, 27, 0, 0, 0, 0],
        anchors: 1,
        lead: 50,
        hold: 90,
        tail: 30,
        ..Default::default()
    }
}
#[test]
fn every_key_and_button_maps_to_its_report() {
    assert_eq!(KEYS.len(), 95);
    assert_eq!(BUTTONS.len(), 5);
    let mut ids = std::collections::HashSet::new();
    for (name, k) in KEYS {
        assert!(ids.insert(k));
        let s: Stroke = Tap::parse("keyTap", Some(name), None, 60).unwrap().into();
        assert_eq!(Stroke::decode(&s.encode()), Some(s));
        let reports = run(s, u64::MAX);
        assert_eq!(reports.len(), 2);
        let mut bytes = [0; 8];
        if k >= 224 {
            bytes[0] = 1 << (k - 224)
        } else {
            bytes[2] = k
        }
        assert_eq!(reports[0].1, Report::Keys(bytes));
        assert_eq!(reports[1].1, Report::Keys([0; 8]));
    }
    assert_eq!(
        Tap::parse("keyTap", Some("Enter"), None, 60)
            .unwrap()
            .output,
        Output::Key(40)
    );
    for (button, mask) in BUTTONS {
        let s: Stroke = Tap::parse("mouseClick", None, Some(button), 60)
            .unwrap()
            .into();
        let reports = run(s, u64::MAX);
        assert_eq!(reports.len(), 2);
        assert_eq!(reports[0].1, Report::Mouse([mask, 0, 0, 0, 0]));
        assert_eq!(reports[1].1, Report::Mouse([0; 5]));
    }
}
#[test]
fn held_arrow_then_shorter_skill_releases_in_reverse_order() {
    assert_eq!(
        run(sample(), 1000),
        vec![
            (0, Report::Keys([0, 0, 79, 0, 0, 0, 0, 0])),
            (50, Report::Keys([0, 0, 79, 27, 0, 0, 0, 0])),
            (140, Report::Keys([0, 0, 79, 0, 0, 0, 0, 0])),
            (170, Report::Keys([0; 8])),
        ]
    );
}
#[test]
fn six_keys_with_mouse_and_every_cancellation_boundary() {
    let s = Stroke {
        usages: [79, 82, 29, 27, 6, 25],
        anchors: 2,
        lead: 32,
        hold: 70,
        tail: 50,
        button: 1,
        twice: true,
        ..Default::default()
    };
    let log = run(s, 1024);
    assert_eq!(
        log.iter()
            .filter(|(_, r)| r == &Report::Mouse([1, 0, 0, 0, 0]))
            .count(),
        2
    );
    for t in 0..=s.duration() + 4 {
        let mut keys = [0; 8];
        let mut mouse = [0; 5];
        for (at, r) in run(s, t) {
            assert!(at <= t);
            match r {
                Report::Keys(k) => keys = k,
                Report::Mouse(b) => mouse = b,
            }
        }
        assert_eq!((keys, mouse), ([0; 8], [0; 5]));
    }
}
#[test]
fn wheel_is_one_relative_report_and_double_tap_is_two() {
    for n in [-8, -1, 1, 8] {
        let s = Stroke {
            wheel: n,
            hold: 30,
            ..Default::default()
        };
        assert_eq!(
            run(s, 5000),
            vec![(1, Report::Mouse([0, 0, 0, n as u8, 0]))]
        );
    }
    let s = Stroke {
        usages: [79, 0, 0, 0, 0, 0],
        hold: 60,
        twice: true,
        ..Default::default()
    };
    let r = run(s, 5000);
    assert_eq!(r.len(), 4);
    assert_eq!(r[2].0 - r[1].0, GAP_MS);
    assert_eq!(r[3].1, Report::Keys([0; 8]));
}
#[test]
fn absolute_click_waits_for_position_and_drag_cannot_latch() {
    for mode in [SEEK, DRAG] {
        let s = Stroke {
            motion: mode,
            button: 1,
            hold: 55,
            ..Default::default()
        };
        let mut p = Playback::start(s, 0).unwrap();
        let mut events = vec![];
        assert_eq!(
            p.tick(0, true, |r| {
                events.push(r);
                true
            }),
            Progress::Moved(0)
        );
        assert_eq!(events.is_empty(), mode == SEEK);
        assert!(!p.nudge(1, 49, 0));
        assert!(!p.nudge(2, 0, 0));
        assert!(p.nudge(1, 6, -5));
        assert!(!p.nudge(1, 6, -5));
        assert_eq!(
            p.tick(5, true, |r| {
                events.push(r);
                true
            }),
            Progress::Moved(1)
        );
        assert_eq!(
            events.last(),
            Some(&Report::Mouse([u8::from(mode == DRAG), 6, 251, 0, 0]))
        );
        assert!(p.nudge(2, 0, 0));
        for ms in 6..100 {
            if p.tick(ms, true, |r| {
                events.push(r);
                true
            }) == Progress::Released
            {
                break;
            }
        }
        assert_eq!(events.last(), Some(&Report::Mouse([0; 5])));
        let mut p = Playback::start(s, 0).unwrap();
        let mut out = vec![];
        for ms in [0, 1, 100, 1200] {
            p.tick(ms, true, |r| {
                out.push(r);
                true
            });
        }
        if mode == SEEK {
            assert!(out.is_empty())
        } else {
            assert_eq!(out.last(), Some(&Report::Mouse([0; 5])))
        }
    }
}
#[test]
fn blocked_usb_release_hits_fault_deadline() {
    let mut p = Playback::start(sample(), 0).unwrap();
    p.tick(0, true, |_| true);
    assert_eq!(p.tick(1, false, |_| false), Progress::Busy);
    assert_eq!(p.tick(26, false, |_| false), Progress::Fault);
}
#[test]
fn reject_dangerous_or_invalid_envelopes() {
    for s in [
        Stroke {
            usages: [224, 226, 76, 0, 0, 0],
            ..sample()
        },
        Stroke {
            usages: [226, 61, 0, 0, 0, 0],
            ..sample()
        },
        Stroke {
            usages: [41, 43, 0, 0, 0, 0],
            ..sample()
        },
        Stroke {
            usages: [79, 79, 0, 0, 0, 0],
            ..sample()
        },
        Stroke {
            usages: [79, 0, 1, 0, 0, 0],
            ..sample()
        },
        Stroke {
            usages: [227, 4, 0, 0, 0, 0],
            ..sample()
        },
        Stroke {
            hold: 3001,
            ..sample()
        },
        Stroke {
            anchors: 7,
            ..sample()
        },
        Stroke {
            motion: DRAG,
            button: 1,
            ..sample()
        },
        Stroke {
            button: 3,
            ..sample()
        },
        Stroke {
            wheel: 9,
            ..sample()
        },
    ] {
        assert!(!s.valid());
        assert!(Stroke::decode(&s.encode()).is_none())
    }
    let long = Stroke {
        hold: 3000,
        usages: [82, 0, 0, 0, 0, 0],
        ..Default::default()
    };
    assert_eq!(run(long, 4500)[1].0, 3001);
}
