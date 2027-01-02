use meridian_pico_link::{validate_actions, Action};
use meridian_pico_wire::{Output, BUTTONS, KEYS};
use serde_json::json;

#[test]
fn desktop_and_rp2350_share_a_closed_action_vocabulary() {
    for (name, usage) in KEYS {
        let req = json!({"kind":"keyTap","key":name,"holdMs":60});
        let value: Action = serde_json::from_value(req.clone()).unwrap();
        assert_eq!(serde_json::to_value(&value).unwrap(), req);
        assert_eq!(value.tap().unwrap().output, Output::Key(usage));
    }
    for (name, mask) in BUTTONS {
        let req = json!({"kind":"mouseClick","button":name,"holdMs":55});
        let value: Action = serde_json::from_value(req.clone()).unwrap();
        assert_eq!(serde_json::to_value(&value).unwrap(), req);
        assert_eq!(value.tap().unwrap().output, Output::Button(mask));
    }
}

#[test]
fn no_arbitrary_code_or_coordinates() {
    for req in [
        json!({"kind":"keyTap","key":"KeyW","holdMs":29}),
        json!({"kind":"keyTap","key":"Escape","holdMs":60}),
        json!({"kind":"keyTap","key":"Space","holdMs":1000}),
        json!({"kind":"keyTap","key":"Space","holdMs":50,"repeat":2}),
        json!({"kind":"mouseClick","button":"four","holdMs":60}),
        json!({"kind":"mouseClick","button":"right","holdMs":60,"x":2}),
        json!({"kind":"pointClick","button":"left","holdMs":60,"x":2,"y":2}),
        json!({"kind":"script","script":"test"}),
        json!({"kind":"keyTap","key":"MetaLeft","holdMs":60}),
    ] {
        if let Ok(value) = serde_json::from_value::<Action>(req) {
            assert!(value.tap().is_err())
        }
    }
}
#[test]
fn approval_must_be_limited_and_nonempty() {
    let key = Action::Key {
        key: "KeyW".into(),
        hold: 60,
    };
    assert!(validate_actions(&[], 1).is_err());
    for n in [0, 6, 255] {
        assert!(validate_actions(std::slice::from_ref(&key), n).is_err())
    }
    assert!(validate_actions(&vec![key.clone(); 25], 1).is_err());
    for n in 1..=5 {
        assert!(validate_actions(std::slice::from_ref(&key), n).is_ok())
    }
}

#[test]
fn host_checks_offsets_and_scope_before_serialization() {
    use meridian_pico_link::{Gesture, Pointer};
    let mut g = Gesture {
        keys: vec!["KeyX".into()],
        held: vec!["ArrowRight".into()],
        lead_ms: 130,
        tail_ms: 300,
        ..Gesture::default()
    };
    let s = Action::Stroke(g.clone()).stroke().unwrap();
    assert_eq!(s.duration(), 490);
    assert_eq!(s.usages, [79, 27, 0, 0, 0, 0]);
    g.keys.clear();
    g.held.clear();
    g.lead_ms = 0;
    g.tail_ms = 0;
    g.pointer = Pointer::Client { x: -1, y: 200 };
    assert!(Action::Stroke(g.clone()).stroke().is_err());
    g.pointer = Pointer::Relative { x: 0, y: 0 };
    assert!(Action::Stroke(g.clone()).stroke().is_err());
    g.pointer = Pointer::Recognition;
    assert!(Action::Stroke(g.clone()).stroke().is_err());
    g.button = Some("left".into());
    assert_eq!(
        Action::Stroke(g.clone()).stroke().unwrap().motion,
        meridian_pico_wire::SEEK
    );
    g.pointer = Pointer::Drag { x: 74, y: 158 };
    assert_eq!(
        Action::Stroke(g.clone()).stroke().unwrap().motion,
        meridian_pico_wire::DRAG
    );
    g.button = Some("right".into());
    assert!(Action::Stroke(g).stroke().is_err());
}
