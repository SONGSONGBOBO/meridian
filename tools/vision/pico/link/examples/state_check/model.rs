use meridian_pico_link::{validate_for, Action, Gesture, Info, Limits, V3_LIMITS};
use meridian_pico_wire::{FLASH_ID_V3, RAM_ID_V3};
use serde::Serialize;
use std::collections::BTreeSet;

pub const WORKER_FRESH_MS: u64 = 300;
pub const RENEW_FIRST_MS: u64 = 60;
pub const RENEW_INTERVAL_MS: u64 = 100;
pub const TOOL_FRESH_GUARD_MS: u64 = 280;
pub const LEASE_MARGIN_MS: u64 = 80;
pub const ASYNC_CLEAR_GRACE_MS: u64 = 60;
pub const HOLD_EARLY_TOLERANCE_MS: u64 = 40;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Scenario {
    Hold,
    Lease,
    Stop,
    Blur,
    Timed,
    StateMouse,
}

impl Scenario {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "hold" => Ok(Self::Hold),
            "lease" => Ok(Self::Lease),
            "stop" => Ok(Self::Stop),
            "blur" => Ok(Self::Blur),
            "timed" => Ok(Self::Timed),
            "stateMouse" => Ok(Self::StateMouse),
            _ => Err(format!("unknown scenario {value:?}")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Hold => "hold",
            Self::Lease => "lease",
            Self::Stop => "stop",
            Self::Blur => "blur",
            Self::Timed => "timed",
            Self::StateMouse => "stateMouse",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            Self::Hold => "4 s ArrowRight hold with nested KeyX/Space taps and a left click",
            Self::Lease => "stop renew_state while UI polling continues; require bounded release",
            Self::Stop => "cancel the Worker during a held state; require bounded release",
            Self::Blur => "normally foreground a second owned blank window; require blur release",
            Self::Timed => "one V3 ordinary-key Stroke held for 3250 ms",
            Self::StateMouse => "held left button, nested keyboard taps, then explicit empty state",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Trigger {
    None,
    LeaseStopRenew,
    StopWorker,
    BlurWindow,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputSet {
    pub keys: Vec<String>,
    pub buttons: Vec<String>,
}

impl InputSet {
    #[cfg(test)]
    pub fn new(keys: &[&str], buttons: &[&str]) -> Self {
        let mut value = Self {
            keys: keys.iter().map(|key| (*key).to_owned()).collect(),
            buttons: buttons.iter().map(|button| (*button).to_owned()).collect(),
        };
        value.sort_dedup();
        value
    }

    pub fn is_empty(&self) -> bool {
        self.keys.is_empty() && self.buttons.is_empty()
    }

    pub fn sort_dedup(&mut self) {
        self.keys.sort();
        self.keys.dedup();
        self.buttons.sort();
        self.buttons.dedup();
    }

    fn key_set(&self) -> BTreeSet<String> {
        self.keys.iter().cloned().collect()
    }

    fn button_set(&self) -> BTreeSet<String> {
        self.buttons.iter().cloned().collect()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StepEffect {
    State(InputSet),
    Tap(InputSet),
}

impl StepEffect {
    pub fn input_set(&self) -> &InputSet {
        match self {
            Self::State(value) | Self::Tap(value) => value,
        }
    }

    pub fn is_empty_state(&self) -> bool {
        matches!(self, Self::State(value) if value.is_empty())
    }
}

#[derive(Clone, Debug)]
pub struct PlanStep {
    pub index: u8,
    pub scheduled_ms: u64,
    pub action: Action,
    pub label: &'static str,
    pub effect: StepEffect,
    pub expected_hold_ms: Option<u64>,
}

#[derive(Clone, Debug)]
pub struct ScenarioPlan {
    pub steps: Vec<PlanStep>,
    pub limit: u8,
    pub trigger_ms: Option<u64>,
    pub trigger: Trigger,
    pub renewal_required_until_ms: Option<u64>,
    pub target_hold_ms: Option<u64>,
    pub minimum_hold_ms: u64,
    pub quiet_ms: u64,
    pub worker_duration_ms: u64,
    pub overall_timeout_ms: u64,
}

impl ScenarioPlan {
    pub fn actions(&self) -> Vec<Action> {
        self.steps.iter().map(|step| step.action.clone()).collect()
    }

    pub fn finish_step(&self) -> Option<&PlanStep> {
        self.steps
            .iter()
            .rev()
            .find(|step| step.effect.is_empty_state())
    }
}

pub fn effect_for(action: &Action) -> Result<StepEffect, String> {
    let mut set = match action {
        Action::State { keys, button } => InputSet {
            keys: keys.clone(),
            buttons: button.iter().cloned().collect(),
        },
        Action::Key { key, .. } => InputSet {
            keys: vec![key.clone()],
            buttons: vec![],
        },
        Action::Click { button, .. } => InputSet {
            keys: vec![],
            buttons: vec![button.clone()],
        },
        Action::Stroke(gesture) => InputSet {
            keys: gesture
                .held
                .iter()
                .chain(gesture.keys.iter())
                .cloned()
                .collect(),
            buttons: gesture.button.iter().cloned().collect(),
        },
    };
    set.sort_dedup();
    if set.is_empty() && !matches!(action, Action::State { .. }) {
        return Err("plan action has no key or button output".into());
    }
    Ok(if matches!(action, Action::State { .. }) {
        StepEffect::State(set)
    } else {
        StepEffect::Tap(set)
    })
}

fn step(
    index: usize,
    scheduled_ms: u64,
    action: Action,
    label: &'static str,
    expected_hold_ms: Option<u64>,
) -> Result<PlanStep, String> {
    Ok(PlanStep {
        index: u8::try_from(index).map_err(|_| "plan has too many steps")?,
        scheduled_ms,
        effect: effect_for(&action)?,
        action,
        label,
        expected_hold_ms,
    })
}

fn state_step(
    index: usize,
    scheduled_ms: u64,
    keys: &[&str],
    button: Option<&str>,
    label: &'static str,
) -> Result<PlanStep, String> {
    step(
        index,
        scheduled_ms,
        Action::State {
            keys: keys.iter().map(|key| (*key).to_owned()).collect(),
            button: button.map(str::to_owned),
        },
        label,
        None,
    )
}

fn key_step(
    index: usize,
    scheduled_ms: u64,
    key: &str,
    hold: u8,
    label: &'static str,
) -> Result<PlanStep, String> {
    step(
        index,
        scheduled_ms,
        Action::Key {
            key: key.into(),
            hold,
        },
        label,
        Some(u64::from(hold)),
    )
}

fn click_step(
    index: usize,
    scheduled_ms: u64,
    button: &str,
    hold: u8,
    label: &'static str,
) -> Result<PlanStep, String> {
    step(
        index,
        scheduled_ms,
        Action::Click {
            button: button.into(),
            hold,
        },
        label,
        Some(u64::from(hold)),
    )
}

fn timed_step() -> Result<PlanStep, String> {
    step(
        0,
        0,
        Action::Stroke(Gesture {
            keys: vec!["KeyX".into()],
            hold_ms: 3250,
            ..Gesture::default()
        }),
        "single-v3-long-key",
        Some(3250),
    )
}

pub fn build_plan(scenario: Scenario) -> Result<ScenarioPlan, String> {
    let steps = match scenario {
        Scenario::Hold => vec![
            state_step(0, 0, &["ArrowRight"], None, "hold-start")?,
            key_step(1, 400, "KeyX", 70, "nested-tap")?,
            key_step(2, 850, "KeyX", 70, "nested-tap")?,
            key_step(3, 1300, "Space", 70, "nested-tap")?,
            click_step(4, 1750, "left", 80, "nested-click")?,
            key_step(5, 2300, "Space", 70, "nested-tap")?,
            state_step(6, 4000, &[], None, "release-empty")?,
        ],
        Scenario::Lease | Scenario::Stop | Scenario::Blur => {
            vec![state_step(0, 0, &["ArrowRight"], None, "hold-start")?]
        }
        Scenario::Timed => vec![timed_step()?],
        Scenario::StateMouse => vec![
            state_step(0, 0, &[], Some("left"), "mouse-hold-start")?,
            key_step(1, 450, "KeyX", 70, "nested-key-while-mouse-held")?,
            key_step(2, 950, "Space", 70, "nested-key-while-mouse-held")?,
            state_step(3, 1600, &[], None, "release-empty")?,
        ],
    };
    let limit = u8::try_from(steps.len()).map_err(|_| "plan has too many actions")?;
    if steps.is_empty() || steps.len() > usize::from(V3_LIMITS.max_actions) {
        return Err("plan action count is outside V3 limits".into());
    }
    let first = steps.first().ok_or("plan has no first step")?.scheduled_ms;
    if first != 0 {
        return Err("first plan step must start at offset zero".into());
    }
    for pair in steps.windows(2) {
        if pair[1].scheduled_ms <= pair[0].scheduled_ms {
            return Err("plan step offsets must increase".into());
        }
    }
    let (
        trigger_ms,
        trigger,
        renewal_required_until_ms,
        target_hold_ms,
        minimum_hold_ms,
        quiet_ms,
        worker_duration_ms,
        overall_timeout_ms,
    ) = match scenario {
        Scenario::Hold => (
            None,
            Trigger::None,
            Some(4000),
            Some(4000),
            3500,
            500,
            9000,
            22000,
        ),
        Scenario::Lease => (
            Some(900),
            Trigger::LeaseStopRenew,
            Some(900),
            Some(900),
            850,
            550,
            6000,
            20000,
        ),
        Scenario::Stop => (
            Some(900),
            Trigger::StopWorker,
            Some(900),
            Some(900),
            850,
            450,
            6000,
            20000,
        ),
        Scenario::Blur => (
            Some(900),
            Trigger::BlurWindow,
            Some(900),
            Some(900),
            850,
            550,
            6000,
            20000,
        ),
        Scenario::Timed => (
            None,
            Trigger::None,
            None,
            Some(3250),
            3250,
            500,
            9000,
            22000,
        ),
        Scenario::StateMouse => (
            None,
            Trigger::None,
            Some(1600),
            Some(1600),
            1400,
            450,
            7000,
            20000,
        ),
    };
    if let (Some(until), Some(last)) = (
        renewal_required_until_ms,
        steps.iter().map(|step| step.scheduled_ms).max(),
    ) {
        if until < last {
            return Err("renewal window ends before the final plan step".into());
        }
    }
    Ok(ScenarioPlan {
        steps,
        limit,
        trigger_ms,
        trigger,
        renewal_required_until_ms,
        target_hold_ms,
        minimum_hold_ms,
        quiet_ms,
        worker_duration_ms,
        overall_timeout_ms,
    })
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidatedDevice {
    pub v3: bool,
    pub firmware: String,
    pub capabilities: Vec<String>,
    pub limits: Limits,
    pub pattern_count: usize,
    pub action_count: usize,
    pub action_limit: u8,
    pub worker_duration_ms: u64,
    pub required_hold_ms: u64,
    pub worker_freshness_ms: u64,
    pub checks: Vec<&'static str>,
}

pub fn validate_v3(plan: &ScenarioPlan, info: &Info) -> Result<ValidatedDevice, String> {
    if !info.device.hid {
        return Err("diagnostic-only firmware is not an input device".into());
    }
    if !matches!(info.firmware.as_str(), RAM_ID_V3 | FLASH_ID_V3) {
        return Err(format!(
            "scenario requires V3 input firmware, got {}",
            info.firmware
        ));
    }
    if info.limits != V3_LIMITS {
        return Err(format!("scenario requires exact V3 limits, got {info:?}"));
    }
    if info.limits.state_lease_ms == 0 {
        return Err("V3 state lease limit is zero".into());
    }
    if !info
        .capabilities
        .iter()
        .any(|capability| capability == "heldState")
    {
        return Err("V3 firmware did not declare heldState capability".into());
    }
    let required_hold_ms = plan
        .target_hold_ms
        .ok_or("plan does not declare a required hold duration")?;
    if required_hold_ms > info.limits.max_hold_ms {
        return Err(format!(
            "plan hold {required_hold_ms} ms exceeds limit {} ms",
            info.limits.max_hold_ms
        ));
    }
    if plan.steps.len() > usize::from(info.limits.max_actions) {
        return Err("plan actions exceed maxActions".into());
    }
    if plan.worker_duration_ms > info.limits.max_run_ms {
        return Err("worker duration exceeds maxRunMs".into());
    }
    let patterns = validate_for(
        &plan.actions(),
        plan.limit,
        plan.worker_duration_ms,
        info.limits,
    )?;
    if patterns.is_empty() {
        return Err("no validated action patterns".into());
    }
    Ok(ValidatedDevice {
        v3: true,
        firmware: info.firmware.clone(),
        capabilities: info.capabilities.clone(),
        limits: info.limits,
        pattern_count: patterns.len(),
        action_count: plan.steps.len(),
        action_limit: plan.limit,
        worker_duration_ms: plan.worker_duration_ms,
        required_hold_ms,
        worker_freshness_ms: WORKER_FRESH_MS,
        checks: vec![
            "input-device",
            "firmware-v3",
            "limits-equal-v3",
            "heldState-capability",
            "hold-within-maxHold",
            "actions-within-maxActions",
            "duration-within-maxRun",
            "patterns-validated-by-link",
        ],
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RenewalDecision {
    Stale,
    Wait,
    Call,
}

pub fn renewal_decision(fresh_age_ms: u64, since_last_call_ms: Option<u64>) -> RenewalDecision {
    if fresh_age_ms >= TOOL_FRESH_GUARD_MS {
        return RenewalDecision::Stale;
    }
    match since_last_call_ms {
        None if fresh_age_ms >= RENEW_FIRST_MS => RenewalDecision::Call,
        Some(gap) if gap >= RENEW_INTERVAL_MS => RenewalDecision::Call,
        _ => RenewalDecision::Wait,
    }
}

pub fn lease_release_within_limit(release_ms: u64, state_lease_ms: u64) -> bool {
    release_ms <= state_lease_ms.saturating_add(LEASE_MARGIN_MS)
}

pub fn lease_async_clear_checks(
    from_last_renew_ms: f64,
    after_release_ms: f64,
    worker_fresh_ms: u64,
) -> (bool, bool) {
    (
        from_last_renew_ms <= (worker_fresh_ms + LEASE_MARGIN_MS) as f64,
        after_release_ms <= ASYNC_CLEAR_GRACE_MS as f64,
    )
}

pub fn release_timeout_still_applicable(
    quiet_started: bool,
    release_observed: bool,
    gate_clear: bool,
) -> bool {
    !quiet_started && !release_observed && !gate_clear
}

pub fn early_hold_release(observed_ms: u64, required_ms: u64) -> bool {
    observed_ms.saturating_add(HOLD_EARLY_TOLERANCE_MS) < required_ms
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DownDisposition {
    New,
    Repeat,
    Invalid,
}

pub fn key_down_disposition(lparam: u64) -> DownDisposition {
    let previous = (lparam >> 30) & 1;
    let transition = (lparam >> 31) & 1;
    match (previous, transition) {
        (0, 0) => DownDisposition::New,
        (1, 0) => DownDisposition::Repeat,
        _ => DownDisposition::Invalid,
    }
}

pub fn key_up_flags_valid(lparam: u64) -> bool {
    let previous = (lparam >> 30) & 1;
    let transition = (lparam >> 31) & 1;
    previous == 1 && transition == 1
}

pub fn resolved_virtual_key(
    reported_vk: u32,
    owned_window: bool,
    ime_virtual_key: Option<u32>,
) -> Result<u32, String> {
    if reported_vk != 0xe5 {
        return Ok(reported_vk);
    }
    if !owned_window {
        return Err("VK_PROCESSKEY arrived outside a private owned window".into());
    }
    match ime_virtual_key {
        Some(vk) if vk != 0 => Ok(vk),
        _ => Err("ImmGetVirtualKey did not resolve the original virtual key".into()),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GateDecision {
    ExpectedDown,
    ExpectedUp,
    Release,
    AutoRepeatIgnored,
    IgnoredStationaryMouseMove,
    Reject(String),
}

impl GateDecision {
    pub fn accepted(&self) -> bool {
        !matches!(self, Self::Reject(_))
    }

    pub fn ignored(&self) -> bool {
        matches!(
            self,
            Self::AutoRepeatIgnored | Self::IgnoredStationaryMouseMove
        )
    }

    pub fn reject_reason(&self) -> Option<&str> {
        match self {
            Self::Reject(reason) => Some(reason),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MouseMoveEvidence {
    pub role_is_primary: bool,
    pub client_point: [i32; 2],
    pub client_origin: [i32; 2],
    pub baseline_cursor: [i32; 2],
    pub physical_cursor: [i32; 2],
    pub hit_is_primary: bool,
    pub baseline_in_client: bool,
}

pub fn stationary_mouse_move_allowed(evidence: &MouseMoveEvidence) -> bool {
    evidence.role_is_primary
        && evidence.hit_is_primary
        && evidence.baseline_in_client
        && evidence.client_origin[0]
            .checked_add(evidence.client_point[0])
            .zip(evidence.client_origin[1].checked_add(evidence.client_point[1]))
            == Some((evidence.baseline_cursor[0], evidence.baseline_cursor[1]))
        && evidence.physical_cursor == evidence.baseline_cursor
}

#[cfg(test)]
pub fn stationary_mouse_sequence_allowed(evidence: &[MouseMoveEvidence]) -> bool {
    evidence.iter().all(stationary_mouse_move_allowed)
}

#[derive(Clone, Debug, Default)]
pub struct InputPolicy {
    held_keys: BTreeSet<String>,
    held_buttons: BTreeSet<String>,
    tap_keys: BTreeSet<String>,
    tap_buttons: BTreeSet<String>,
    releasing_keys: BTreeSet<String>,
    releasing_buttons: BTreeSet<String>,
    down_keys: BTreeSet<String>,
    down_buttons: BTreeSet<String>,
    tap_down_seen: BTreeSet<String>,
    tap_up_seen: BTreeSet<String>,
    tap_button_down_seen: BTreeSet<String>,
    tap_button_up_seen: BTreeSet<String>,
    release_only: bool,
}

impl InputPolicy {
    pub fn begin_state(&mut self, target: &InputSet) -> Result<(), String> {
        if !self.tap_keys.is_empty() || !self.tap_buttons.is_empty() {
            return Err("cannot change state while a tap action is active".into());
        }
        let next_keys = target.key_set();
        let next_buttons = target.button_set();
        self.releasing_keys
            .extend(self.held_keys.difference(&next_keys).cloned());
        self.releasing_buttons
            .extend(self.held_buttons.difference(&next_buttons).cloned());
        self.held_keys = next_keys;
        self.held_buttons = next_buttons;
        Ok(())
    }

    pub fn begin_tap(&mut self, taps: &InputSet) -> Result<(), String> {
        if self.release_only {
            return Err("cannot start a tap while releasing".into());
        }
        if !self.tap_keys.is_empty() || !self.tap_buttons.is_empty() {
            return Err("a tap action is already active".into());
        }
        let keys = taps.key_set();
        let buttons = taps.button_set();
        if keys.is_empty() && buttons.is_empty() {
            return Err("tap action has no output".into());
        }
        if keys.iter().any(|key| self.held_keys.contains(key)) {
            return Err("tap key overlaps an already held key".into());
        }
        if buttons
            .iter()
            .any(|button| self.held_buttons.contains(button))
        {
            return Err("tap button overlaps an already held button".into());
        }
        self.tap_keys = keys;
        self.tap_buttons = buttons;
        self.tap_down_seen.clear();
        self.tap_up_seen.clear();
        self.tap_button_down_seen.clear();
        self.tap_button_up_seen.clear();
        Ok(())
    }

    pub fn finish_tap(&mut self) -> Result<(), String> {
        if !self.tap_complete() {
            return Err("tap transition is not complete".into());
        }
        self.tap_keys.clear();
        self.tap_buttons.clear();
        self.tap_down_seen.clear();
        self.tap_up_seen.clear();
        self.tap_button_down_seen.clear();
        self.tap_button_up_seen.clear();
        Ok(())
    }

    pub fn begin_release_only(&mut self) {
        self.release_only = true;
    }

    pub fn state_complete(&self, target: &InputSet) -> bool {
        self.held_keys == target.key_set()
            && self.held_buttons == target.button_set()
            && self.down_keys == target.key_set()
            && self.down_buttons == target.button_set()
    }

    pub fn tap_complete(&self) -> bool {
        if self.tap_keys.is_empty() && self.tap_buttons.is_empty() {
            return false;
        }
        self.tap_keys.iter().all(|key| {
            self.tap_down_seen.contains(key)
                && self.tap_up_seen.contains(key)
                && !self.down_keys.contains(key)
        }) && self.tap_buttons.iter().all(|button| {
            self.tap_button_down_seen.contains(button)
                && self.tap_button_up_seen.contains(button)
                && !self.down_buttons.contains(button)
        })
    }

    pub fn on_key_down(&mut self, key: &str, auto_repeat: bool) -> GateDecision {
        if auto_repeat {
            return if self.down_keys.contains(key) {
                GateDecision::AutoRepeatIgnored
            } else {
                GateDecision::Reject(format!(
                    "auto-repeat KeyDown for {key} without an active down"
                ))
            };
        }
        if self.release_only {
            return GateDecision::Reject(format!("new KeyDown {key} during release-only stop"));
        }
        if self.down_keys.contains(key) {
            return GateDecision::Reject(format!("duplicate KeyDown {key} without KeyUp"));
        }
        if self.held_keys.contains(key) {
            self.down_keys.insert(key.to_owned());
            return GateDecision::ExpectedDown;
        }
        if self.tap_keys.contains(key) {
            if self.tap_up_seen.contains(key) {
                return GateDecision::Reject(format!("KeyDown {key} re-pressed after KeyUp"));
            }
            self.down_keys.insert(key.to_owned());
            self.tap_down_seen.insert(key.to_owned());
            return GateDecision::ExpectedDown;
        }
        GateDecision::Reject(format!("unexpected KeyDown {key}"))
    }

    pub fn on_key_up(&mut self, key: &str) -> GateDecision {
        if !self.down_keys.contains(key) {
            return GateDecision::Reject(format!("KeyUp {key} without a tracked KeyDown"));
        }
        if self.release_only {
            self.down_keys.remove(key);
            self.releasing_keys.remove(key);
            return GateDecision::Release;
        }
        if self.releasing_keys.remove(key) {
            self.down_keys.remove(key);
            return GateDecision::Release;
        }
        if self.tap_keys.contains(key) {
            if self.tap_up_seen.contains(key) {
                return GateDecision::Reject(format!("duplicate KeyUp {key}"));
            }
            self.down_keys.remove(key);
            self.tap_up_seen.insert(key.to_owned());
            return GateDecision::ExpectedUp;
        }
        if self.held_keys.contains(key) {
            return GateDecision::Reject(format!("early KeyUp {key} while state is still held"));
        }
        GateDecision::Reject(format!("unexpected KeyUp {key}"))
    }

    pub fn on_button_down(&mut self, button: &str) -> GateDecision {
        if self.release_only {
            return GateDecision::Reject(format!(
                "new button down {button} during release-only stop"
            ));
        }
        if self.down_buttons.contains(button) {
            return GateDecision::Reject(format!(
                "duplicate button down {button} without button up"
            ));
        }
        if self.held_buttons.contains(button) {
            self.down_buttons.insert(button.to_owned());
            return GateDecision::ExpectedDown;
        }
        if self.tap_buttons.contains(button) {
            if self.tap_button_up_seen.contains(button) {
                return GateDecision::Reject(format!("button {button} re-pressed after release"));
            }
            self.down_buttons.insert(button.to_owned());
            self.tap_button_down_seen.insert(button.to_owned());
            return GateDecision::ExpectedDown;
        }
        GateDecision::Reject(format!("unexpected button down {button}"))
    }

    pub fn on_button_up(&mut self, button: &str) -> GateDecision {
        if !self.down_buttons.contains(button) {
            return GateDecision::Reject(format!(
                "button up {button} without a tracked button down"
            ));
        }
        if self.release_only {
            self.down_buttons.remove(button);
            self.releasing_buttons.remove(button);
            return GateDecision::Release;
        }
        if self.releasing_buttons.remove(button) {
            self.down_buttons.remove(button);
            return GateDecision::Release;
        }
        if self.tap_buttons.contains(button) {
            if self.tap_button_up_seen.contains(button) {
                return GateDecision::Reject(format!("duplicate button up {button}"));
            }
            self.down_buttons.remove(button);
            self.tap_button_up_seen.insert(button.to_owned());
            return GateDecision::ExpectedUp;
        }
        if self.held_buttons.contains(button) {
            return GateDecision::Reject(format!(
                "early button up {button} while state is still held"
            ));
        }
        GateDecision::Reject(format!("unexpected button up {button}"))
    }

    pub fn allowed_async_keys(&self) -> BTreeSet<String> {
        if self.release_only {
            return self.down_keys.clone();
        }
        let mut allowed = self.held_keys.clone();
        allowed.extend(self.tap_keys.iter().cloned());
        allowed.extend(self.releasing_keys.iter().cloned());
        allowed.extend(self.down_keys.iter().cloned());
        allowed
    }

    pub fn allowed_async_buttons(&self) -> BTreeSet<String> {
        if self.release_only {
            return self.down_buttons.clone();
        }
        let mut allowed = self.held_buttons.clone();
        allowed.extend(self.tap_buttons.iter().cloned());
        allowed.extend(self.releasing_buttons.iter().cloned());
        allowed.extend(self.down_buttons.iter().cloned());
        allowed
    }

    pub fn unexpected_async_keys(&self, current: &BTreeSet<String>) -> Vec<String> {
        let allowed = self.allowed_async_keys();
        current.difference(&allowed).cloned().collect()
    }

    pub fn unexpected_async_buttons(&self, current: &BTreeSet<String>) -> Vec<String> {
        let allowed = self.allowed_async_buttons();
        current.difference(&allowed).cloned().collect()
    }

    pub fn missing_held_keys(&self, current: &BTreeSet<String>) -> Vec<String> {
        if self.release_only {
            return vec![];
        }
        self.held_keys
            .union(&BTreeSet::new())
            .filter(|key| self.down_keys.contains(*key) && !current.contains(*key))
            .cloned()
            .collect()
    }

    pub fn missing_held_buttons(&self, current: &BTreeSet<String>) -> Vec<String> {
        if self.release_only {
            return vec![];
        }
        self.held_buttons
            .union(&BTreeSet::new())
            .filter(|button| self.down_buttons.contains(*button) && !current.contains(*button))
            .cloned()
            .collect()
    }

    pub fn active_down_keys(&self) -> Vec<String> {
        self.down_keys.iter().cloned().collect()
    }

    pub fn active_down_buttons(&self) -> Vec<String> {
        self.down_buttons.iter().cloned().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use meridian_pico_link::Device;

    fn info(limits: Limits, firmware: &str, capabilities: &[&str]) -> Info {
        Info {
            device: Device {
                port: "COM0".into(),
                serial: "0000000000000001".into(),
                hid: true,
            },
            firmware: firmware.into(),
            latency_ms: 1.0,
            capabilities: capabilities.iter().map(|value| (*value).into()).collect(),
            limits,
        }
    }

    #[test]
    fn scenario_parser_is_strict() {
        assert_eq!(Scenario::parse("hold"), Ok(Scenario::Hold));
        assert_eq!(Scenario::parse("stateMouse"), Ok(Scenario::StateMouse));
        assert!(Scenario::parse("").is_err());
        assert!(Scenario::parse("HOLD").is_err());
        assert!(Scenario::parse("state-mouse").is_err());
    }

    #[test]
    fn hold_plan_has_more_than_six_ordered_steps_and_nested_outputs() {
        let plan = build_plan(Scenario::Hold).unwrap();
        assert_eq!(plan.steps.len(), 7);
        assert!(plan.steps.len() > 6);
        assert!(
            matches!(&plan.steps[0].effect, StepEffect::State(value) if value.keys == ["ArrowRight"])
        );
        assert_eq!(plan.steps[4].label, "nested-click");
        assert!(
            matches!(&plan.steps[4].effect, StepEffect::Tap(value) if value.buttons == ["left"])
        );
        assert!(plan.steps[6].effect.is_empty_state());
        assert_eq!(plan.target_hold_ms, Some(4000));
        assert!(plan.minimum_hold_ms >= 3500);
        for pair in plan.steps.windows(2) {
            assert!(pair[0].scheduled_ms < pair[1].scheduled_ms);
        }
    }

    #[test]
    fn timed_plan_is_one_3250ms_v3_stroke() {
        let plan = build_plan(Scenario::Timed).unwrap();
        assert_eq!(plan.steps.len(), 1);
        match &plan.steps[0].action {
            Action::Stroke(gesture) => {
                assert_eq!(gesture.keys, ["KeyX"]);
                assert_eq!(gesture.hold_ms, 3250);
                assert_eq!(gesture.held, Vec::<String>::new());
            }
            other => panic!("unexpected action: {other:?}"),
        }
    }

    #[test]
    fn all_scenarios_validate_against_exact_v3_limits() {
        let caps = ["keyTap", "mouseClick", "pointClick", "status", "heldState"];
        for scenario in [
            Scenario::Hold,
            Scenario::Lease,
            Scenario::Stop,
            Scenario::Blur,
            Scenario::Timed,
            Scenario::StateMouse,
        ] {
            let plan = build_plan(scenario).unwrap();
            let checked = validate_v3(&plan, &info(V3_LIMITS, RAM_ID_V3, &caps)).unwrap();
            assert!(checked.v3);
            assert_eq!(checked.limits, V3_LIMITS);
            assert!(checked.checks.contains(&"patterns-validated-by-link"));
        }
        let plan = build_plan(Scenario::Timed).unwrap();
        assert!(validate_v3(
            &plan,
            &info(meridian_pico_link::V2_LIMITS, FLASH_ID_V3, &caps)
        )
        .is_err());
        assert!(validate_v3(
            &plan,
            &info(V3_LIMITS, RAM_ID_V3, &["keyTap", "mouseClick", "status"])
        )
        .is_err());
    }

    #[test]
    fn renewal_schedule_respects_freshness_guard_and_intervals() {
        assert_eq!(renewal_decision(0, None), RenewalDecision::Wait);
        assert_eq!(renewal_decision(59, None), RenewalDecision::Wait);
        assert_eq!(renewal_decision(60, None), RenewalDecision::Call);
        assert_eq!(renewal_decision(150, Some(99)), RenewalDecision::Wait);
        assert_eq!(renewal_decision(150, Some(100)), RenewalDecision::Call);
        assert_eq!(renewal_decision(279, Some(0)), RenewalDecision::Wait);
        assert_eq!(renewal_decision(280, Some(0)), RenewalDecision::Stale);
        assert_eq!(renewal_decision(300, Some(0)), RenewalDecision::Stale);
    }

    #[test]
    fn hold_policy_rejects_early_release_repress_and_ignores_auto_repeat() {
        let hold = InputSet::new(&["ArrowRight"], &[]);
        let empty = InputSet::default();
        let mut policy = InputPolicy::default();
        policy.begin_state(&hold).unwrap();
        assert_eq!(
            policy.on_key_down("ArrowRight", false),
            GateDecision::ExpectedDown
        );
        assert_eq!(
            policy.on_key_down("ArrowRight", true),
            GateDecision::AutoRepeatIgnored
        );
        assert!(policy.on_key_up("ArrowRight").reject_reason().is_some());
        assert!(policy.on_key_down("KeyX", false).reject_reason().is_some());
        assert_eq!(policy.active_down_keys(), vec!["ArrowRight"]);
        policy.begin_state(&empty).unwrap();
        assert_eq!(policy.on_key_up("ArrowRight"), GateDecision::Release);
        assert!(policy.state_complete(&empty));
        assert!(policy
            .on_key_down("ArrowRight", false)
            .reject_reason()
            .is_some());
    }

    #[test]
    fn nested_taps_allow_overlay_without_releasing_the_held_key() {
        let hold = InputSet::new(&["ArrowRight"], &[]);
        let tap = InputSet::new(&["KeyX"], &[]);
        let empty = InputSet::default();
        let mut policy = InputPolicy::default();
        policy.begin_state(&hold).unwrap();
        assert_eq!(
            policy.on_key_down("ArrowRight", false),
            GateDecision::ExpectedDown
        );
        policy.begin_tap(&tap).unwrap();
        assert_eq!(
            policy.on_key_down("KeyX", false),
            GateDecision::ExpectedDown
        );
        assert_eq!(
            policy.on_key_down("KeyX", true),
            GateDecision::AutoRepeatIgnored
        );
        assert_eq!(policy.on_key_up("KeyX"), GateDecision::ExpectedUp);
        assert!(policy.tap_complete());
        assert!(policy.on_key_down("KeyX", false).reject_reason().is_some());
        policy.finish_tap().unwrap();
        assert_eq!(
            policy.on_key_down("ArrowRight", true),
            GateDecision::AutoRepeatIgnored
        );
        policy.begin_state(&empty).unwrap();
        assert_eq!(policy.on_key_up("ArrowRight"), GateDecision::Release);
    }

    #[test]
    fn cleanup_allows_only_release_not_new_presses() {
        let hold = InputSet::new(&["ArrowRight"], &[]);
        let mut policy = InputPolicy::default();
        policy.begin_state(&hold).unwrap();
        assert_eq!(
            policy.on_key_down("ArrowRight", false),
            GateDecision::ExpectedDown
        );
        policy.begin_release_only();
        assert!(policy.on_key_down("KeyX", false).reject_reason().is_some());
        assert_eq!(
            policy.on_key_down("ArrowRight", true),
            GateDecision::AutoRepeatIgnored
        );
        assert_eq!(policy.on_key_up("ArrowRight"), GateDecision::Release);
        assert!(policy
            .on_key_down("ArrowRight", false)
            .reject_reason()
            .is_some());
    }

    #[test]
    fn mouse_hold_can_overlay_keyboard_and_requires_button_release_order() {
        let mouse = InputSet::new(&[], &["left"]);
        let key = InputSet::new(&["KeyX"], &[]);
        let empty = InputSet::default();
        let mut policy = InputPolicy::default();
        policy.begin_state(&mouse).unwrap();
        assert_eq!(policy.on_button_down("left"), GateDecision::ExpectedDown);
        policy.begin_tap(&key).unwrap();
        assert_eq!(
            policy.on_key_down("KeyX", false),
            GateDecision::ExpectedDown
        );
        assert_eq!(policy.on_key_up("KeyX"), GateDecision::ExpectedUp);
        policy.finish_tap().unwrap();
        assert!(policy.on_button_up("left").reject_reason().is_some());
        policy.begin_state(&empty).unwrap();
        assert_eq!(policy.on_button_up("left"), GateDecision::Release);
        assert!(policy.state_complete(&empty));
    }

    #[test]
    fn async_scan_detects_unexpected_keys_and_missing_held_key() {
        let hold = InputSet::new(&["ArrowRight"], &[]);
        let mut policy = InputPolicy::default();
        policy.begin_state(&hold).unwrap();
        assert_eq!(
            policy.on_key_down("ArrowRight", false),
            GateDecision::ExpectedDown
        );
        let current = BTreeSet::from(["ArrowRight".to_owned(), "KeyQ".to_owned()]);
        assert_eq!(policy.unexpected_async_keys(&current), vec!["KeyQ"]);
        let missing = BTreeSet::new();
        assert_eq!(policy.missing_held_keys(&missing), vec!["ArrowRight"]);
    }

    #[test]
    fn key_message_flags_separate_repeat_from_new_down_and_key_up() {
        assert_eq!(key_down_disposition(0), DownDisposition::New);
        assert_eq!(key_down_disposition(1u64 << 30), DownDisposition::Repeat);
        assert_eq!(
            key_down_disposition((1u64 << 30) | (1u64 << 31)),
            DownDisposition::Invalid
        );
        assert!(key_up_flags_valid((1u64 << 30) | (1u64 << 31)));
        assert!(!key_up_flags_valid(0));
        assert!(!key_up_flags_valid(1u64 << 30));
    }

    #[test]
    fn ime_process_key_requires_owned_window_and_original_key_matched_by_policy() {
        assert_eq!(resolved_virtual_key(0x58, true, None), Ok(0x58));
        assert_eq!(resolved_virtual_key(0xe5, true, Some(0x58)), Ok(0x58));
        assert_eq!(resolved_virtual_key(0xe5, true, Some(0x1b)), Ok(0x1b));
        assert!(resolved_virtual_key(0xe5, false, Some(0x58)).is_err());
        assert!(resolved_virtual_key(0xe5, true, None).is_err());
        assert!(resolved_virtual_key(0xe5, true, Some(0)).is_err());

        let mut policy = InputPolicy::default();
        policy.begin_tap(&InputSet::new(&["KeyX"], &[])).unwrap();
        let expected = resolved_virtual_key(0xe5, true, Some(0x58)).unwrap();
        let unexpected = resolved_virtual_key(0xe5, true, Some(0x51)).unwrap();
        assert_eq!(expected, 0x58);
        assert_eq!(unexpected, 0x51);
        assert!(policy.on_key_down("KeyQ", false).reject_reason().is_some());
        assert_eq!(
            policy.on_key_down("KeyX", false),
            GateDecision::ExpectedDown
        );
    }

    #[test]
    fn timing_helpers_keep_explicit_safety_margins() {
        assert!(lease_release_within_limit(450, 450));
        assert!(lease_release_within_limit(530, 450));
        assert!(!lease_release_within_limit(531, 450));
        assert!(early_hold_release(3209, 3250));
        assert!(!early_hold_release(3210, 3250));
        assert!(early_hold_release(3959, 4000));
        assert!(!early_hold_release(3960, 4000));
    }

    #[test]
    fn release_timeout_never_extends_into_quiet_after_first_up_or_async_clear() {
        assert!(release_timeout_still_applicable(false, false, false));
        assert!(!release_timeout_still_applicable(false, true, false));
        assert!(!release_timeout_still_applicable(false, false, true));
        assert!(!release_timeout_still_applicable(true, false, false));
        assert!(!release_timeout_still_applicable(true, true, true));
    }

    #[test]
    fn lease_async_clear_uses_last_renew_and_key_up_origins() {
        let last_renew = 867.990_f64;
        let trigger = 900.133_f64;
        let key_up = 1175.613_f64;
        let async_clear = 1176.044_f64;
        let from_last_renew_to_clear = async_clear - last_renew;
        let after_release = async_clear - key_up;
        let trigger_to_clear = async_clear - trigger;
        assert!((from_last_renew_to_clear - 308.054).abs() < 1e-6);
        assert!((after_release - 0.431).abs() < 1e-6);
        assert!(trigger_to_clear > 275.0);
        assert_eq!(
            lease_async_clear_checks(from_last_renew_to_clear, after_release, 300),
            (true, true)
        );
        assert_eq!(lease_async_clear_checks(380.0, 60.0, 300), (true, true));
        assert_eq!(lease_async_clear_checks(380.01, 0.0, 300), (false, true));
        assert_eq!(lease_async_clear_checks(0.0, 60.01, 300), (true, false));
    }

    #[test]
    fn stationary_mouse_reports_require_exact_same_owned_point_everywhere() {
        let base = MouseMoveEvidence {
            role_is_primary: true,
            client_point: [223, 151],
            client_origin: [1660, 924],
            baseline_cursor: [1883, 1075],
            physical_cursor: [1883, 1075],
            hit_is_primary: true,
            baseline_in_client: true,
        };
        assert!(stationary_mouse_move_allowed(&base));
        assert!(stationary_mouse_sequence_allowed(&[base, base, base]));
        for bad in [
            MouseMoveEvidence {
                role_is_primary: false,
                ..base
            },
            MouseMoveEvidence {
                client_point: [224, 151],
                physical_cursor: [1884, 1075],
                ..base
            },
            MouseMoveEvidence {
                client_point: [224, 151],
                ..base
            },
            MouseMoveEvidence {
                physical_cursor: [1884, 1075],
                ..base
            },
            MouseMoveEvidence {
                hit_is_primary: false,
                ..base
            },
            MouseMoveEvidence {
                baseline_in_client: false,
                ..base
            },
        ] {
            assert!(!stationary_mouse_move_allowed(&bad));
        }
    }

    #[test]
    fn quiet_period_mouse_sequence_stops_on_any_displacement_even_if_it_returns() {
        let base = MouseMoveEvidence {
            role_is_primary: true,
            client_point: [223, 151],
            client_origin: [1660, 924],
            baseline_cursor: [1883, 1075],
            physical_cursor: [1883, 1075],
            hit_is_primary: true,
            baseline_in_client: true,
        };
        let moved = MouseMoveEvidence {
            client_point: [224, 151],
            physical_cursor: [1884, 1075],
            ..base
        };
        let returned = base;
        assert!(!stationary_mouse_sequence_allowed(&[moved, returned]));
        assert!(stationary_mouse_sequence_allowed(&[base; 32]));
        let decision = GateDecision::IgnoredStationaryMouseMove;
        assert!(decision.accepted());
        assert!(decision.ignored());
    }

    #[test]
    fn effect_for_maps_all_plan_action_forms() {
        let state = Action::State {
            keys: vec!["ArrowRight".into()],
            button: Some("left".into()),
        };
        assert_eq!(
            effect_for(&state).unwrap(),
            StepEffect::State(InputSet::new(&["ArrowRight"], &["left"]))
        );
        let click = Action::Click {
            button: "left".into(),
            hold: 60,
        };
        assert_eq!(
            effect_for(&click).unwrap(),
            StepEffect::Tap(InputSet::new(&[], &["left"]))
        );
    }

    #[test]
    fn every_scenario_plan_is_accepted_by_the_input_policy_in_order() {
        for scenario in [
            Scenario::Hold,
            Scenario::Lease,
            Scenario::Stop,
            Scenario::Blur,
            Scenario::Timed,
            Scenario::StateMouse,
        ] {
            let plan = build_plan(scenario).unwrap();
            let mut policy = InputPolicy::default();
            let mut keys = BTreeSet::new();
            let mut buttons = BTreeSet::new();
            for step in &plan.steps {
                match &step.effect {
                    StepEffect::State(target) => {
                        policy.begin_state(target).unwrap();
                        for key in target.keys.clone() {
                            if !keys.contains(&key) {
                                assert_eq!(
                                    policy.on_key_down(&key, false),
                                    GateDecision::ExpectedDown,
                                    "{scenario:?} step {} key {key}",
                                    step.index
                                );
                                keys.insert(key);
                            }
                        }
                        for button in target.buttons.clone() {
                            if !buttons.contains(&button) {
                                assert_eq!(
                                    policy.on_button_down(&button),
                                    GateDecision::ExpectedDown
                                );
                                buttons.insert(button);
                            }
                        }
                        let stale_keys = keys
                            .iter()
                            .filter(|key| !target.keys.contains(key))
                            .cloned()
                            .collect::<Vec<_>>();
                        for key in stale_keys {
                            assert_eq!(
                                policy.on_key_up(&key),
                                GateDecision::Release,
                                "{scenario:?} step {} key {key}",
                                step.index
                            );
                            keys.remove(&key);
                        }
                        let stale_buttons = buttons
                            .iter()
                            .filter(|button| !target.buttons.contains(button))
                            .cloned()
                            .collect::<Vec<_>>();
                        for button in stale_buttons {
                            assert_eq!(policy.on_button_up(&button), GateDecision::Release);
                            buttons.remove(&button);
                        }
                        assert!(policy.state_complete(target));
                    }
                    StepEffect::Tap(target) => {
                        policy.begin_tap(target).unwrap();
                        for key in &target.keys {
                            assert_eq!(policy.on_key_down(key, false), GateDecision::ExpectedDown);
                            assert_eq!(policy.on_key_up(key), GateDecision::ExpectedUp);
                        }
                        for button in &target.buttons {
                            assert_eq!(policy.on_button_down(button), GateDecision::ExpectedDown);
                            assert_eq!(policy.on_button_up(button), GateDecision::ExpectedUp);
                        }
                        assert!(policy.tap_complete());
                        policy.finish_tap().unwrap();
                    }
                }
            }
            let final_state = InputSet::default();
            if matches!(
                scenario,
                Scenario::Hold | Scenario::Timed | Scenario::StateMouse
            ) {
                assert!(policy.state_complete(&final_state));
            } else {
                assert!(keys == BTreeSet::from(["ArrowRight".to_owned()]));
                assert!(policy.active_down_keys() == vec!["ArrowRight"]);
            }
        }
    }
}
