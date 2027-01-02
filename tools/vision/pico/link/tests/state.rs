use meridian_pico_link::{
    validate_actions, validate_for, Action, Gesture, Limits, V2_LIMITS, V3_LIMITS,
};
use meridian_pico_wire as wire;
use serde_json::json;

fn key(name: &str, hold: u8) -> Action {
    Action::Key {
        key: name.into(),
        hold,
    }
}

fn gesture_key(name: &str, hold: u16) -> Action {
    Action::Stroke(Gesture {
        keys: vec![name.into()],
        hold_ms: hold,
        ..Gesture::default()
    })
}

fn state(keys: &[&str], button: Option<&str>) -> Action {
    Action::State {
        keys: keys.iter().map(|key| (*key).into()).collect(),
        button: button.map(String::from),
    }
}

#[test]
fn limits_are_camel_case_and_match_both_protocols() {
    assert_eq!(
        V2_LIMITS,
        Limits {
            max_actions: 5,
            max_run_ms: 30_000,
            max_hold_ms: 3_000,
            max_patterns: 20,
            state_lease_ms: 0,
        }
    );
    assert_eq!(
        V3_LIMITS,
        Limits {
            max_actions: 64,
            max_run_ms: 120_000,
            max_hold_ms: 30_000,
            max_patterns: 20,
            state_lease_ms: 450,
        }
    );
    assert_eq!(
        serde_json::to_value(V3_LIMITS).unwrap(),
        json!({
            "maxActions": 64,
            "maxRunMs": 120000,
            "maxHoldMs": 30000,
            "maxPatterns": 20,
            "stateLeaseMs": 450,
        })
    );
    assert_eq!(
        serde_json::to_value(V2_LIMITS).unwrap(),
        json!({
            "maxActions": 5,
            "maxRunMs": 30000,
            "maxHoldMs": 3000,
            "maxPatterns": 20,
            "stateLeaseMs": 0,
        })
    );
}

#[test]
fn state_action_roundtrips_and_encodes_press_and_release() {
    let request = json!({
        "kind": "state",
        "keys": ["ArrowRight", "KeyX"],
        "button": "left",
    });
    let action: Action = serde_json::from_value(request.clone()).unwrap();
    assert_eq!(serde_json::to_value(&action).unwrap(), request);
    assert_eq!(
        action,
        Action::State {
            keys: vec!["ArrowRight".into(), "KeyX".into()],
            button: Some("left".into()),
        }
    );
    let stroke = action.stroke().unwrap();
    assert_eq!(stroke.motion, wire::STATE);
    assert_eq!(stroke.usages, [79, 27, 0, 0, 0, 0]);
    assert_eq!(stroke.button, 1);
    assert_eq!(stroke.anchors, 0);
    assert_eq!((stroke.lead, stroke.hold, stroke.tail), (0, 0, 0));
    assert!(!stroke.twice);
    assert_eq!(stroke.wheel, 0);
    assert_eq!(stroke.duration(), 0);
    assert_eq!(stroke.budget(), 0);
    assert!(stroke.valid_v3());
    let label = action.label();
    assert!(label.contains("ArrowRight") && label.contains("KeyX") && label.contains("left"));

    let release = state(&[], None);
    let stroke = release.stroke().unwrap();
    assert_eq!(stroke.motion, wire::STATE);
    assert_eq!(stroke.usages, [0; 6]);
    assert_eq!(stroke.button, 0);
    assert!(stroke.valid_v3());
    assert!(release.label().contains("释放"));

    let omitted_button: Action =
        serde_json::from_value(json!({"kind": "state", "keys": ["Space"]})).unwrap();
    assert_eq!(omitted_button, state(&["Space"], None));
}

#[test]
fn state_action_rejects_modifiers_duplicates_overflow_and_unknowns() {
    for invalid in [
        state(&["ControlLeft"], None),
        state(&["ShiftRight", "ArrowLeft"], None),
        state(&["KeyX", "KeyX"], None),
        state(
            &["KeyA", "KeyB", "KeyC", "KeyD", "KeyE", "KeyF", "KeyG"],
            None,
        ),
        state(&["MetaLeft"], None),
        state(&["Escape"], None),
        state(&["KeyX"], Some("four")),
        state(&["KeyX"], Some("wheel")),
    ] {
        assert!(invalid.stroke().is_err(), "{invalid:?}");
    }
    assert!(state(
        &["KeyA", "KeyB", "KeyC", "KeyD", "KeyE", "KeyF"],
        Some("left")
    )
    .stroke()
    .is_ok());
    assert!(spec().is_ok());
}

fn spec() -> Result<(), String> {
    let long = gesture_key("Space", 30_000);
    assert_eq!(long.stroke()?.duration(), 30_000);
    assert!(gesture_key("Space", 30_001).stroke().is_err());
    Ok(())
}

#[test]
fn legacy_validate_actions_stays_strictly_v2() {
    let key = key("KeyW", 60);
    assert!(validate_actions(&[], 1).is_err());
    for limit in [0, 6, 255] {
        assert!(validate_actions(std::slice::from_ref(&key), limit).is_err());
    }
    for limit in 1..=5 {
        assert_eq!(
            validate_actions(std::slice::from_ref(&key), limit)
                .unwrap()
                .len(),
            1
        );
    }
    assert!(validate_actions(&vec![key.clone(); 20], 1).is_ok());
    assert!(validate_actions(&vec![key; 21], 1).is_err());
    assert!(validate_actions(&[state(&["ArrowRight"], None)], 1).is_err());
    assert!(validate_actions(&[gesture_key("Space", 3_001)], 1).is_err());
    assert!(validate_actions(&[gesture_key("Space", 3_000)], 1).is_ok());
}

#[test]
fn validate_for_v2_keeps_strict_fallback_and_dedupes_patterns() {
    let key = key("KeyW", 60);
    assert_eq!(
        validate_for(&[key.clone(), key.clone()], 1, 30_000, V2_LIMITS)
            .unwrap()
            .len(),
        1
    );
    assert!(validate_for(std::slice::from_ref(&key), 5, 30_000, V2_LIMITS).is_ok());
    assert!(validate_for(std::slice::from_ref(&key), 6, 30_000, V2_LIMITS).is_err());
    assert!(validate_for(std::slice::from_ref(&key), 1, 30_000, V2_LIMITS).is_ok());
    assert!(validate_for(std::slice::from_ref(&key), 1, 30_001, V2_LIMITS).is_err());
    assert!(validate_for(std::slice::from_ref(&key), 1, 999, V2_LIMITS).is_err());
    assert!(validate_for(&vec![key.clone(); 5], 5, 30_000, V2_LIMITS).is_ok());
    assert_eq!(
        validate_for(&vec![key.clone(); 6], 5, 30_000, V2_LIMITS)
            .unwrap()
            .len(),
        1
    );
    assert!(validate_for(&[state(&["ArrowRight"], None)], 1, 30_000, V2_LIMITS).is_err());
    assert!(validate_for(&[gesture_key("Space", 5_000)], 1, 30_000, V2_LIMITS).is_err());
    assert!(validate_for(&[gesture_key("Space", 3_000)], 1, 30_000, V2_LIMITS).is_ok());
    let mut randomized_templates = Vec::new();
    for hold in 30..=39 {
        randomized_templates.push(gesture_key("KeyX", hold));
    }
    assert!(validate_for(&randomized_templates, 5, 30_000, V2_LIMITS).is_ok());
}

#[test]
fn validate_for_v3_covers_64_actions_120s_and_30s_hold() {
    let key = key("KeyW", 60);
    assert!(validate_for(std::slice::from_ref(&key), 64, 120_000, V3_LIMITS).is_ok());
    assert!(validate_for(std::slice::from_ref(&key), 65, 120_000, V3_LIMITS).is_err());
    assert!(validate_for(std::slice::from_ref(&key), 1, 999, V3_LIMITS).is_err());
    assert!(validate_for(std::slice::from_ref(&key), 1, 120_000, V3_LIMITS).is_ok());
    assert!(validate_for(std::slice::from_ref(&key), 1, 120_001, V3_LIMITS).is_err());
    assert!(validate_for(&vec![key.clone(); 64], 64, 120_000, V3_LIMITS).is_ok());
    assert!(validate_for(&vec![key; 65], 64, 120_000, V3_LIMITS).is_err());
    let mut many_distinct = Vec::new();
    for hold in 30..=94 {
        many_distinct.push(gesture_key("KeyX", hold));
    }
    assert!(validate_for(&many_distinct, 64, 120_000, V3_LIMITS).is_err());
    assert!(validate_for(&[gesture_key("Space", 30_000)], 1, 120_000, V3_LIMITS).is_ok());
    assert!(validate_for(
        &[state(&["ArrowRight", "KeyX"], Some("left"))],
        1,
        120_000,
        V3_LIMITS
    )
    .is_ok());
    assert!(validate_for(&[state(&[], None)], 1, 120_000, V3_LIMITS).is_ok());
    assert!(validate_for(
        &vec![state(&["ArrowRight"], None); 64],
        64,
        120_000,
        V3_LIMITS
    )
    .is_ok());
}

#[test]
fn validate_for_v3_dedupes_encodings_and_enforces_pattern_count() {
    let tap = key("KeyX", 60);
    let stroke = gesture_key("KeyX", 60);
    assert_eq!(
        tap.stroke().unwrap().encode(),
        stroke.stroke().unwrap().encode()
    );
    let unique = validate_for(&[tap.clone(), stroke, tap], 3, 120_000, V3_LIMITS).unwrap();
    assert_eq!(unique.len(), 1);

    let mut templates = Vec::new();
    for hold in 30..=49 {
        templates.push(gesture_key("KeyX", hold));
    }
    assert_eq!(
        validate_for(&templates, 20, 120_000, V3_LIMITS)
            .unwrap()
            .len(),
        20
    );
    templates.push(gesture_key("KeyX", 50));
    assert!(validate_for(&templates, 21, 120_000, V3_LIMITS).is_err());
}

#[test]
fn validate_for_rejects_unknown_and_oversized_capabilities() {
    let key = key("KeyW", 60);
    let mut tiny = V3_LIMITS;
    tiny.max_actions = 1;
    assert!(validate_for(&[key.clone(), key.clone()], 2, 120_000, tiny).is_err());
    let mut no_patterns = V3_LIMITS;
    no_patterns.max_patterns = 0;
    assert!(validate_for(std::slice::from_ref(&key), 1, 120_000, no_patterns).is_err());
    let mut no_hold = V3_LIMITS;
    no_hold.max_hold_ms = 0;
    assert!(validate_for(&[key], 1, 120_000, no_hold).is_err());

    let mut v2_with_state = V2_LIMITS;
    v2_with_state.state_lease_ms = 450;
    assert!(validate_for(&[state(&["ArrowRight"], None)], 1, 30_000, v2_with_state).is_ok());
}
