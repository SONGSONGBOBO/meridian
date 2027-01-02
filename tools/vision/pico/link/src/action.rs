use super::{wire, Result};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub max_actions: u8,
    pub max_run_ms: u64,
    pub max_hold_ms: u64,
    pub max_patterns: usize,
    pub state_lease_ms: u64,
}

pub const V2_LIMITS: Limits = Limits {
    max_actions: wire::MAX_ACTIONS as u8,
    max_run_ms: wire::RUN_MS,
    max_hold_ms: wire::MAX_DOWN_MS,
    max_patterns: wire::MAX_STROKES,
    state_lease_ms: 0,
};

pub const V3_LIMITS: Limits = Limits {
    max_actions: wire::MAX_ACTIONS_V3 as u8,
    max_run_ms: wire::MAX_RUN_MS_V3,
    max_hold_ms: wire::MAX_DOWN_MS_V3,
    max_patterns: wire::MAX_STROKES,
    state_lease_ms: wire::STATE_LEASE_MS,
};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", deny_unknown_fields)]
pub enum Action {
    #[serde(rename = "keyTap")]
    Key {
        key: String,
        #[serde(rename = "holdMs")]
        hold: u8,
    },
    #[serde(rename = "mouseClick")]
    Click {
        button: String,
        #[serde(rename = "holdMs")]
        hold: u8,
    },
    #[serde(rename = "stroke")]
    Stroke(Gesture),
    #[serde(rename = "state")]
    State {
        keys: Vec<String>,
        button: Option<String>,
    },
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Pointer {
    #[default]
    Current,
    Relative {
        x: i32,
        y: i32,
    },
    Client {
        x: i32,
        y: i32,
    },
    Recognition,
    Drag {
        x: i32,
        y: i32,
    },
    DragBy {
        x: i32,
        y: i32,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Aim {
    pub x: u16,
    pub y: u16,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Gesture {
    pub keys: Vec<String>,
    pub held: Vec<String>,
    pub button: Option<String>,
    pub pointer: Pointer,
    pub wheel: i8,
    pub hold_ms: u16,
    pub lead_ms: u16,
    pub tail_ms: u16,
    pub twice: bool,
}
impl Default for Gesture {
    fn default() -> Self {
        Self {
            keys: vec![],
            held: vec![],
            button: None,
            pointer: Pointer::Current,
            wheel: 0,
            hold_ms: 60,
            lead_ms: 0,
            tail_ms: 0,
            twice: false,
        }
    }
}
impl Action {
    pub fn tap(&self) -> Result<wire::Tap> {
        match self {
            Self::Key { key, hold } => wire::Tap::parse("keyTap", Some(key), None, *hold),
            Self::Click { button, hold } => {
                wire::Tap::parse("mouseClick", None, Some(button), *hold)
            }
            Self::Stroke(_) | Self::State { .. } => None,
        }
        .ok_or_else(|| "单击键位或时长不在白名单".to_string())
    }
    pub fn pointer(&self) -> &Pointer {
        if let Self::Stroke(g) = self {
            &g.pointer
        } else {
            &Pointer::Current
        }
    }
    pub fn stroke(&self) -> Result<wire::Stroke> {
        if let Self::State { keys, button } = self {
            return state_stroke(keys, button.as_deref());
        }
        let Self::Stroke(g) = self else {
            return self.tap().map(Into::into);
        };
        if g.keys.len() + g.held.len() > 6 {
            return Err("组合最多 6 个键".into());
        }
        let mut usages = [0; 6];
        for (i, k) in g.held.iter().chain(&g.keys).enumerate() {
            usages[i] = wire::KEYS.iter().find(|v| v.0 == k).ok_or("未知键位")?.1;
        }
        let button = match &g.button {
            None => 0,
            Some(b) => {
                wire::BUTTONS
                    .iter()
                    .find(|v| v.0 == b)
                    .ok_or("未知鼠标按钮")?
                    .1
            }
        };
        let motion = match g.pointer {
            Pointer::Current => wire::HERE,
            Pointer::Recognition if button != 0 => wire::SEEK,
            Pointer::Relative { x, y } | Pointer::DragBy { x, y }
                if x.unsigned_abs() <= 2048 && y.unsigned_abs() <= 2048 && (x != 0 || y != 0) =>
            {
                if matches!(g.pointer, Pointer::DragBy { .. }) {
                    wire::DRAG
                } else {
                    wire::SEEK
                }
            }
            Pointer::Client { x, y } | Pointer::Drag { x, y }
                if (0..32768).contains(&x) && (0..32768).contains(&y) =>
            {
                if matches!(g.pointer, Pointer::Drag { .. }) {
                    wire::DRAG
                } else {
                    wire::SEEK
                }
            }
            _ => return Err("坐标无效，识别框定位必须绑定鼠标单击".into()),
        };
        let s = wire::Stroke {
            usages,
            anchors: g.held.len() as u8,
            button,
            lead: g.lead_ms,
            hold: g.hold_ms,
            tail: g.tail_ms,
            twice: g.twice,
            motion,
            wheel: g.wheel,
        };
        s.valid_v3()
            .then_some(s)
            .ok_or_else(|| "本机动作无效，请检查键位、组合及总时长".into())
    }
    pub fn label(&self) -> String {
        match self {
            Self::Key { key, hold } => format!("{key} {hold} ms"),
            Self::Click { button, hold } => format!("当前指针 {button} {hold} ms"),
            Self::Stroke(g) => {
                let mut fields = vec![];
                if !g.held.is_empty() {
                    fields.push(format!(
                        "持续按住 {}，先按 {} ms、延后释放 {} ms",
                        g.held.join("+"),
                        g.lead_ms,
                        g.tail_ms
                    ))
                }
                match g.pointer {
                    Pointer::Current => {}
                    Pointer::Recognition => fields.push("定位到本帧识别框中心".into()),
                    Pointer::Relative { x, y } => fields.push(format!("相对移动 ({x},{y})")),
                    Pointer::Client { x, y } => fields.push(format!("客户区定位 ({x},{y})")),
                    Pointer::Drag { x, y } => fields.push(format!("左键拖至客户区 ({x},{y})")),
                    Pointer::DragBy { x, y } => fields.push(format!("左键拖动 ({x},{y})")),
                }
                if !g.keys.is_empty() {
                    fields.push(g.keys.join("+"))
                }
                if let Some(b) = &g.button {
                    fields.push(format!("鼠标 {b}"))
                }
                if g.twice {
                    fields.push("双击".into())
                }
                if g.wheel != 0 {
                    fields.push(format!("滚轮 {:+} 格", g.wheel))
                }
                fields.push(format!("{} ms", g.hold_ms));
                fields.join(" · ")
            }
            Self::State { keys, button } => {
                let mut fields = Vec::new();
                if !keys.is_empty() {
                    fields.push(keys.join("+"));
                }
                if let Some(button) = button {
                    fields.push(format!("鼠标 {button}"));
                }
                if fields.is_empty() {
                    "释放全部保持".into()
                } else {
                    format!("保持 {}", fields.join(" + "))
                }
            }
        }
    }
}

fn state_stroke(keys: &[String], button: Option<&str>) -> Result<wire::Stroke> {
    if keys.len() > 6 {
        return Err("保持状态最多 6 个按键".into());
    }
    let mut usages = [0u8; 6];
    for (index, key) in keys.iter().enumerate() {
        let usage = wire::KEYS
            .iter()
            .find(|entry| entry.0 == key)
            .map(|entry| entry.1)
            .ok_or("未知键位")?;
        if usage >= 224 {
            return Err("保持状态不允许修饰键".into());
        }
        if usages[..index].contains(&usage) {
            return Err("保持状态不能包含重复键".into());
        }
        usages[index] = usage;
    }
    let button = match button {
        None => 0,
        Some(name) => {
            wire::BUTTONS
                .iter()
                .find(|entry| entry.0 == name)
                .ok_or("未知鼠标按键")?
                .1
        }
    };
    let stroke = wire::Stroke {
        usages,
        button,
        motion: wire::STATE,
        ..wire::Stroke::default()
    };
    stroke
        .valid_v3()
        .then_some(stroke)
        .ok_or_else(|| "保持状态字段无效".into())
}

pub fn validate_actions(actions: &[Action], limit: u8) -> Result<Vec<wire::Stroke>> {
    if actions.is_empty() || actions.len() > wire::MAX_STROKES || !(1..=5).contains(&limit) {
        return Err("动作授权清单或次数无效".into());
    }
    actions
        .iter()
        .map(|action| {
            if matches!(action, Action::State { .. }) {
                return Err("V2 设备不支持保持状态".into());
            }
            let stroke = action.stroke()?;
            (stroke.valid() && stroke.motion != wire::STATE)
                .then_some(stroke)
                .ok_or_else(|| "动作超出 V2 设备范围".into())
        })
        .collect()
}

fn arm_payload_len(strokes: &[wire::Stroke], limit: u8, duration_ms: u64, v3: bool) -> usize {
    let patterns: Vec<String> = strokes
        .iter()
        .map(|stroke| stroke.encode().to_string())
        .collect();
    let mut payload = serde_json::json!({
        "protocol": 1,
        "session": "0".repeat(16),
        "nonce": "0".repeat(32),
        "device": format!("{}{}", wire::DEVICE_PREFIX, "0".repeat(16)),
        "issuedAt": 9_007_199_254_740_991u64,
        "limit": limit,
        "allowed": [],
        "patterns": patterns,
    });
    if v3 {
        payload["durationMs"] = serde_json::json!(duration_ms);
    }
    serde_json::to_vec(&payload)
        .map(|bytes| bytes.len())
        .unwrap_or(usize::MAX)
}

pub fn validate_for(
    actions: &[Action],
    limit: u8,
    duration_ms: u64,
    limits: Limits,
) -> Result<Vec<wire::Stroke>> {
    if actions.is_empty() {
        return Err("动作授权清单不能为空".into());
    }
    if actions.len() > usize::from(limits.max_actions).max(limits.max_patterns) {
        return Err("动作清单数量超出设备上限".into());
    }
    if limit == 0 || limit > limits.max_actions {
        return Err("动作次数超出设备上限".into());
    }
    if !(1000..=limits.max_run_ms).contains(&duration_ms) {
        return Err("授权时长超出设备范围".into());
    }
    if limits.max_patterns == 0 || limits.max_hold_ms == 0 {
        return Err("设备能力上限无效".into());
    }
    let v3 = limits.state_lease_ms > 0;
    let max_patterns = limits.max_patterns.min(wire::MAX_STROKES);
    let mut unique: Vec<wire::Stroke> = Vec::new();
    let mut encoded: Vec<String> = Vec::new();
    for action in actions {
        let stroke = action.stroke()?;
        let state = stroke.motion == wire::STATE;
        if state {
            if !v3 || !stroke.valid_v3() {
                return Err("该设备不支持此保持状态".into());
            }
        } else if v3 {
            if !stroke.valid_v3() {
                return Err("动作超出 V3 设备范围".into());
            }
        } else if !stroke.valid() || stroke.motion == wire::STATE {
            return Err("动作超出 V2 设备范围".into());
        }
        if !state && stroke.duration() > limits.max_hold_ms {
            return Err("动作按住时长超出设备上限".into());
        }
        let code = stroke.encode().to_string();
        if !encoded.contains(&code) {
            encoded.push(code);
            unique.push(stroke);
        }
    }
    if unique.len() > max_patterns {
        return Err("动作模板数量超出设备上限".into());
    }
    if arm_payload_len(&unique, limit, duration_ms, v3) > wire::MAX_PAYLOAD {
        return Err("动作模板超出通信包长度上限".into());
    }
    Ok(unique)
}

pub(crate) fn validate_against_held(held: Option<&wire::Stroke>, action: &Action) -> Result<()> {
    let Some(held) = held else {
        return Ok(());
    };
    if matches!(action, Action::State { .. }) {
        return Ok(());
    }
    let stroke = action.stroke()?;
    if !stroke.compatible_with_held(held) {
        return Err("保持状态与新动作重叠、超限或存在危险组合".into());
    }
    if held.button != 0 && stroke.is_pointer() {
        return Err("保持鼠标键时不允许额外指针动作".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hold(keys: &[&str], button: Option<&str>) -> wire::Stroke {
        Action::State {
            keys: keys.iter().map(|key| (*key).into()).collect(),
            button: button.map(String::from),
        }
        .stroke()
        .unwrap()
    }

    fn key(name: &str, hold_ms: u8) -> Action {
        Action::Key {
            key: name.into(),
            hold: hold_ms,
        }
    }

    #[test]
    fn holding_direction_allows_short_x_but_rejects_overlap_limit_and_modifiers() {
        let right = hold(&["ArrowRight"], None);
        assert!(validate_against_held(Some(&right), &key("KeyX", 60)).is_ok());
        assert!(validate_against_held(Some(&right), &key("ArrowRight", 60)).is_err());
        assert!(validate_against_held(Some(&right), &key("ShiftLeft", 60)).is_err());
        assert!(validate_against_held(
            Some(&right),
            &Action::Click {
                button: "left".into(),
                hold: 60,
            }
        )
        .is_ok());

        let many = hold(&["KeyA", "KeyB", "KeyC", "KeyD", "KeyE", "KeyF"], None);
        let extra = Action::Stroke(Gesture {
            keys: vec!["KeyX".into(), "KeyY".into()],
            ..Gesture::default()
        });
        assert!(validate_against_held(Some(&many), &extra).is_err());
    }

    #[test]
    fn holding_mouse_button_allows_keys_but_rejects_pointer_actions() {
        let mouse = hold(&["ArrowRight"], Some("left"));
        assert!(validate_against_held(Some(&mouse), &key("KeyX", 60)).is_ok());
        for action in [
            Action::Click {
                button: "left".into(),
                hold: 60,
            },
            Action::Click {
                button: "right".into(),
                hold: 60,
            },
            Action::Stroke(Gesture {
                pointer: Pointer::Relative { x: 1, y: 0 },
                ..Gesture::default()
            }),
        ] {
            assert!(validate_against_held(Some(&mouse), &action).is_err());
        }
        assert!(validate_against_held(
            Some(&mouse),
            &Action::State {
                keys: vec!["KeyX".into()],
                button: None,
            }
        )
        .is_ok());
    }

    #[test]
    fn holding_keys_without_mouse_button_still_allows_pointer_motion() {
        let right = hold(&["ArrowRight"], None);
        let action = Action::Stroke(Gesture {
            keys: vec!["KeyX".into()],
            pointer: Pointer::Relative { x: 10, y: 0 },
            ..Gesture::default()
        });
        assert!(validate_against_held(Some(&right), &action).is_ok());
    }
}
