use super::{wire, Limits, Result, V2_LIMITS, V3_LIMITS};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

pub(crate) const STATE_RENEW_INTERVAL: Duration = Duration::from_millis(100);
pub(crate) const STATE_FRESH_MS: u64 = 300;

pub(crate) struct Negotiated {
    pub firmware: String,
    pub limits: Limits,
    pub v3: bool,
    pub capabilities: Vec<String>,
}

pub(crate) fn negotiate(hid: bool, value: &Value) -> Result<Negotiated> {
    let firmware = value["firmware"].as_str().unwrap_or_default();
    let name = value["device"].as_str().unwrap_or_default();
    let ticket = name.strip_prefix(wire::DEVICE_PREFIX).unwrap_or_default();
    if ticket.len() != 16 || !ticket.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("设备握手标识无效".into());
    }
    let (v3, limits, expected_caps): (bool, Limits, &[&str]) =
        if hid && matches!(firmware, wire::RAM_ID | wire::FLASH_ID) {
            (
                false,
                V2_LIMITS,
                &["keyTap", "mouseClick", "pointClick", "status"],
            )
        } else if hid && matches!(firmware, wire::RAM_ID_V3 | wire::FLASH_ID_V3) {
            (
                true,
                V3_LIMITS,
                &["keyTap", "mouseClick", "pointClick", "status", "heldState"],
            )
        } else if !hid && firmware == wire::TEST_ID {
            (false, V2_LIMITS, &["status"])
        } else if !hid && firmware == wire::TEST_ID_V3 {
            (true, V3_LIMITS, &["status"])
        } else {
            return Err("未知固件或设备类型与固件版本不符".into());
        };
    if value["capabilities"] != json!(expected_caps) {
        return Err("握手能力与固件版本不符".into());
    }
    let expected_limits = serde_json::to_value(V3_LIMITS).map_err(|_| "设备能力编码失败")?;
    match v3 {
        false if value.get("limits").is_some() => return Err("V2 固件不应声明 V3 能力".into()),
        true if hid && value.get("limits") != Some(&expected_limits) => {
            return Err("V3 能力上限与固件不符".into())
        }
        true if !hid
            && value
                .get("limits")
                .is_some_and(|limits| limits != &expected_limits) =>
        {
            return Err("诊断固件能力上限无效".into())
        }
        _ => {}
    }
    Ok(Negotiated {
        firmware: firmware.into(),
        limits,
        v3,
        capabilities: expected_caps.iter().map(|s| (*s).into()).collect(),
    })
}

pub(crate) fn is_empty_state(stroke: &wire::Stroke) -> bool {
    stroke.motion == wire::STATE
        && stroke.button == 0
        && stroke.usages.iter().all(|&usage| usage == 0)
}

pub(crate) fn state_budget(stroke: &wire::Stroke) -> u64 {
    if stroke.motion == wire::STATE {
        0
    } else {
        stroke.budget()
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct StateHold {
    stroke: Option<wire::Stroke>,
    token: Option<String>,
    seq: u16,
    since: Option<Instant>,
    last_renew: Option<Instant>,
    renew_at: Option<Instant>,
    pending: bool,
}

impl StateHold {
    pub fn held(&self) -> Option<&wire::Stroke> {
        self.stroke.as_ref()
    }

    pub fn clear(&mut self) {
        *self = Self::default();
    }

    pub fn begin_state_action(&mut self) -> Result<()> {
        if self.pending {
            return Err("已有保持状态动作等待回执".into());
        }
        self.pending = true;
        Ok(())
    }

    pub fn cancel_pending(&mut self) {
        self.pending = false;
    }

    pub fn on_state_ack(
        &mut self,
        stroke: wire::Stroke,
        token: String,
        now: Instant,
        max_hold: Duration,
    ) -> Result<()> {
        self.pending = false;
        if is_empty_state(&stroke) {
            self.clear();
            return Ok(());
        }
        let since = if self.stroke.is_some() {
            self.since.unwrap_or(now)
        } else {
            now
        };
        if now.saturating_duration_since(since) >= max_hold {
            self.clear();
            return Err("保持状态已达最长持续时间".into());
        }
        self.stroke = Some(stroke);
        self.token = Some(token);
        self.since = Some(since);
        self.seq = 0;
        self.last_renew = Some(now);
        self.renew_at = Some(now + STATE_RENEW_INTERVAL);
        Ok(())
    }

    pub fn check_expiry(&self, now: Instant, max_hold: Duration) -> Result<()> {
        if self
            .since
            .is_some_and(|since| now.saturating_duration_since(since) >= max_hold)
        {
            return Err("保持状态已达最长持续时间".into());
        }
        Ok(())
    }

    pub fn can_run_for(&self, now: Instant, duration: Duration, max_hold: Duration) -> Result<()> {
        if self.since.is_some_and(|since| {
            now.saturating_duration_since(since)
                .saturating_add(duration)
                .saturating_add(Duration::from_millis(50))
                > max_hold
        }) {
            return Err("保持状态会在动作完成前到期".into());
        }
        Ok(())
    }

    pub fn due_renewal(
        &mut self,
        now: Instant,
        lease: Duration,
        interval: Duration,
    ) -> Result<Option<(u16, String)>> {
        if self.pending {
            return Ok(None);
        }
        let (Some(last), Some(token)) = (self.last_renew, self.token.as_ref()) else {
            return Ok(None);
        };
        if now.saturating_duration_since(last) >= lease.saturating_sub(Duration::from_millis(80)) {
            return Err("保持状态续约即将失效，已停止并释放".into());
        }
        if self.renew_at.is_some_and(|due| now >= due) {
            self.seq = self.seq.checked_add(1).ok_or("保持状态续约序号溢出")?;
            self.last_renew = Some(now);
            self.renew_at = Some(now + interval);
            return Ok(Some((self.seq, token.clone())));
        }
        Ok(None)
    }

    pub fn force_renewal(
        &mut self,
        now: Instant,
        lease: Duration,
        interval: Duration,
    ) -> Result<Option<(u16, String)>> {
        if self.pending {
            return Ok(None);
        }
        let (Some(last), Some(token)) = (self.last_renew, self.token.as_ref()) else {
            return Ok(None);
        };
        if now.saturating_duration_since(last) >= lease.saturating_sub(Duration::from_millis(50)) {
            return Err("保持状态已过期，无法续约".into());
        }
        self.seq = self.seq.checked_add(1).ok_or("保持状态续约序号溢出")?;
        self.last_renew = Some(now);
        self.renew_at = Some(now + interval);
        Ok(Some((self.seq, token.clone())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Action;
    use serde_json::json;

    fn state(keys: &[&str], button: Option<&str>) -> wire::Stroke {
        Action::State {
            keys: keys.iter().map(|key| (*key).into()).collect(),
            button: button.map(String::from),
        }
        .stroke()
        .unwrap()
    }

    fn welcome(firmware: &str, capabilities: Value, limits: Option<Value>) -> Value {
        let mut value = json!({
            "protocol": 1,
            "session": "0123456789abcdef",
            "nonce": "0".repeat(32),
            "device": format!("{}{}", wire::DEVICE_PREFIX, "0123456789abcdef"),
            "firmware": firmware,
            "capabilities": capabilities,
        });
        if let Some(limits) = limits {
            value["limits"] = limits;
        }
        value
    }

    fn limits_value(limits: Limits) -> Value {
        serde_json::to_value(limits).unwrap()
    }

    #[test]
    fn handshake_negotiates_exact_v2_and_v3_capabilities() {
        let v2 = negotiate(
            true,
            &welcome(
                wire::RAM_ID,
                json!(["keyTap", "mouseClick", "pointClick", "status"]),
                None,
            ),
        )
        .unwrap();
        assert!(!v2.v3);
        assert_eq!(v2.limits, V2_LIMITS);
        assert_eq!(v2.firmware, wire::RAM_ID);

        let v3 = negotiate(
            true,
            &welcome(
                wire::FLASH_ID_V3,
                json!(["keyTap", "mouseClick", "pointClick", "status", "heldState"]),
                Some(limits_value(V3_LIMITS)),
            ),
        )
        .unwrap();
        assert!(v3.v3);
        assert_eq!(v3.limits, V3_LIMITS);
        assert_eq!(
            v3.capabilities.last().map(String::as_str),
            Some("heldState")
        );

        let diag2 = negotiate(false, &welcome(wire::TEST_ID, json!(["status"]), None)).unwrap();
        assert!(!diag2.v3);
        assert_eq!(diag2.limits, V2_LIMITS);

        let diag3 = negotiate(
            false,
            &welcome(
                wire::TEST_ID_V3,
                json!(["status"]),
                Some(limits_value(V3_LIMITS)),
            ),
        )
        .unwrap();
        assert!(diag3.v3);
        assert_eq!(diag3.limits, V3_LIMITS);
    }

    #[test]
    fn handshake_rejects_unknown_versions_and_mismatched_capabilities() {
        let bad_ticket = json!({
            "firmware": wire::RAM_ID,
            "device": "meridian-pico2-short",
            "capabilities": ["keyTap", "mouseClick", "pointClick", "status"],
        });
        assert!(negotiate(true, &bad_ticket).is_err());

        let bad = [
            (
                true,
                welcome(
                    "mrv1-rust-ram-9",
                    json!(["keyTap", "mouseClick", "pointClick", "status"]),
                    None,
                ),
            ),
            (
                true,
                welcome(
                    wire::RAM_ID,
                    json!(["keyTap", "mouseClick", "pointClick", "status", "heldState"]),
                    Some(limits_value(V3_LIMITS)),
                ),
            ),
            (
                true,
                welcome(
                    wire::RAM_ID_V3,
                    json!(["keyTap", "mouseClick", "pointClick", "status"]),
                    Some(limits_value(V3_LIMITS)),
                ),
            ),
            (
                true,
                welcome(
                    wire::RAM_ID_V3,
                    json!(["keyTap", "mouseClick", "pointClick", "status", "heldState"]),
                    None,
                ),
            ),
            (
                true,
                welcome(
                    wire::RAM_ID_V3,
                    json!(["keyTap", "mouseClick", "pointClick", "status", "heldState"]),
                    Some(json!({
                        "maxActions": 5,
                        "maxRunMs": 30000,
                        "maxHoldMs": 3000,
                        "maxPatterns": 20,
                        "stateLeaseMs": 0,
                    })),
                ),
            ),
            (
                true,
                welcome(
                    wire::RAM_ID,
                    json!(["keyTap", "mouseClick", "pointClick", "status"]),
                    Some(limits_value(V3_LIMITS)),
                ),
            ),
            (
                false,
                welcome(
                    wire::RAM_ID,
                    json!(["keyTap", "mouseClick", "pointClick", "status"]),
                    None,
                ),
            ),
            (true, welcome(wire::TEST_ID, json!(["status"]), None)),
            (
                false,
                welcome(
                    wire::TEST_ID_V3,
                    json!(["status"]),
                    Some(json!({"bad": true})),
                ),
            ),
        ];
        for (hid, value) in bad {
            assert!(negotiate(hid, &value).is_err(), "{value}");
        }
    }

    #[test]
    fn state_events_have_zero_budget_and_renew_from_seq_one() {
        let right = state(&["ArrowRight"], None);
        assert_eq!(state_budget(&right), 0);
        let tap = Action::Key {
            key: "KeyX".into(),
            hold: 60,
        }
        .stroke()
        .unwrap();
        assert_eq!(state_budget(&tap), 60);

        let base = Instant::now();
        let lease = Duration::from_millis(450);
        let interval = Duration::from_millis(100);
        let max = Duration::from_millis(30_000);
        let mut hold = StateHold::default();
        hold.begin_state_action().unwrap();
        hold.on_state_ack(right, "token1".into(), base, max)
            .unwrap();
        assert_eq!(hold.held(), Some(&right));
        assert_eq!(
            hold.due_renewal(base + Duration::from_millis(50), lease, interval)
                .unwrap(),
            None
        );
        assert_eq!(
            hold.due_renewal(base + Duration::from_millis(100), lease, interval)
                .unwrap(),
            Some((1, "token1".into()))
        );
        assert_eq!(
            hold.due_renewal(base + Duration::from_millis(200), lease, interval)
                .unwrap(),
            Some((2, "token1".into()))
        );
    }

    #[test]
    fn pending_state_switch_never_sends_old_token_and_resets_sequence() {
        let base = Instant::now();
        let lease = Duration::from_millis(450);
        let interval = Duration::from_millis(100);
        let max = Duration::from_millis(30_000);
        let mut hold = StateHold::default();
        hold.begin_state_action().unwrap();
        hold.on_state_ack(state(&["ArrowRight"], None), "token1".into(), base, max)
            .unwrap();
        hold.begin_state_action().unwrap();
        assert_eq!(
            hold.due_renewal(base + Duration::from_millis(250), lease, interval)
                .unwrap(),
            None
        );
        let switched = base + Duration::from_millis(250);
        hold.on_state_ack(
            state(&["ArrowRight", "KeyX"], None),
            "token2".into(),
            switched,
            max,
        )
        .unwrap();
        assert_eq!(
            hold.due_renewal(switched + Duration::from_millis(100), lease, interval)
                .unwrap(),
            Some((1, "token2".into()))
        );
        assert_eq!(
            hold.due_renewal(switched + Duration::from_millis(200), lease, interval)
                .unwrap(),
            Some((2, "token2".into()))
        );
    }

    #[test]
    fn normal_action_overlay_keeps_held_token_and_renews_during_wait() {
        let base = Instant::now();
        let lease = Duration::from_millis(450);
        let interval = Duration::from_millis(100);
        let max = Duration::from_millis(30_000);
        let right = state(&["ArrowRight"], None);
        let mut hold = StateHold::default();
        hold.begin_state_action().unwrap();
        hold.on_state_ack(right, "token1".into(), base, max)
            .unwrap();
        // A short KeyX action runs through Link's normal action path; the
        // held state and its renewal token/sequence must stay untouched.
        assert_eq!(
            hold.due_renewal(base + Duration::from_millis(100), lease, interval)
                .unwrap(),
            Some((1, "token1".into()))
        );
        assert_eq!(hold.held(), Some(&right));
        assert_eq!(
            hold.due_renewal(base + Duration::from_millis(200), lease, interval)
                .unwrap(),
            Some((2, "token1".into()))
        );
        assert_eq!(hold.held(), Some(&right));
        hold.cancel_pending();
        assert_eq!(hold.held(), Some(&right));
    }

    #[test]
    fn release_clears_token_and_resending_never_extends_hold_limit() {
        let base = Instant::now();
        let max = Duration::from_millis(30_000);
        let lease = Duration::from_millis(450);
        let interval = Duration::from_millis(100);
        let mut hold = StateHold::default();
        hold.begin_state_action().unwrap();
        hold.on_state_ack(state(&["ArrowRight"], None), "token1".into(), base, max)
            .unwrap();
        let later = base + Duration::from_millis(20_000);
        hold.begin_state_action().unwrap();
        hold.on_state_ack(state(&["ArrowRight"], None), "token2".into(), later, max)
            .unwrap();
        assert!(hold
            .check_expiry(base + Duration::from_millis(29_999), max)
            .is_ok());
        assert!(hold
            .check_expiry(base + Duration::from_millis(30_000), max)
            .is_err());
        let other = base + Duration::from_millis(25_000);
        hold.begin_state_action().unwrap();
        hold.on_state_ack(
            state(&["ArrowRight", "KeyX"], None),
            "token3".into(),
            other,
            max,
        )
        .unwrap();
        assert!(hold
            .check_expiry(base + Duration::from_millis(30_000), max)
            .is_err());
        assert!(hold
            .can_run_for(
                base + Duration::from_millis(28_500),
                Duration::from_millis(1_500),
                max
            )
            .is_err());
        assert!(hold
            .can_run_for(
                base + Duration::from_millis(28_500),
                Duration::from_millis(1_000),
                max
            )
            .is_ok());

        let end = base + Duration::from_millis(29_000);
        hold.begin_state_action().unwrap();
        hold.on_state_ack(state(&[], None), "token4".into(), end, max)
            .unwrap();
        assert_eq!(hold.held(), None);
        assert_eq!(
            hold.due_renewal(end + Duration::from_millis(200), lease, interval)
                .unwrap(),
            None
        );

        hold.begin_state_action().unwrap();
        hold.on_state_ack(
            state(&["ArrowRight"], None),
            "token5".into(),
            end + Duration::from_millis(200),
            max,
        )
        .unwrap();
        assert!(hold
            .check_expiry(end + Duration::from_millis(20_200), max)
            .is_ok());
    }

    #[test]
    fn stale_or_duplicate_pending_actions_fail_closed() {
        let base = Instant::now();
        let lease = Duration::from_millis(450);
        let interval = Duration::from_millis(100);
        let max = Duration::from_millis(30_000);
        let mut hold = StateHold::default();
        hold.begin_state_action().unwrap();
        assert!(hold.begin_state_action().is_err());
        hold.on_state_ack(state(&["ArrowRight"], None), "token1".into(), base, max)
            .unwrap();
        assert!(hold
            .due_renewal(base + Duration::from_millis(400), lease, interval)
            .is_err());
        assert_eq!(
            hold.force_renewal(base + Duration::from_millis(100), lease, interval)
                .unwrap(),
            Some((1, "token1".into()))
        );
        assert!(hold
            .force_renewal(base + Duration::from_millis(500), lease, interval)
            .is_err());
    }
}
