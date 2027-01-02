//! One native, human-confirmed test sequence. No recording or script execution.
//! The client can renew/cancel the current test but cannot append actions to it.
use crate::{
    pad::{birth, button_id, control_down, expected, key_id, Panel},
    run::{Permit, State as WorkerState, Worker},
    validate_for as validate_link_plan, wire, Action, Limits, Pointer, Result, V2_LIMITS,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::RecvTimeoutError,
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::HWND,
    UI::WindowsAndMessaging::{GetForegroundWindow, IsIconic, IsWindowVisible},
};

pub const DEFAULT_DURATION_MS: u64 = 30_000;
pub const MIN_DURATION_MS: u64 = 1_000;
pub const MAX_DURATION_MS: u64 = 120_000;
pub const MAX_STEPS: usize = 64;
const RENEW_EVERY: Duration = Duration::from_millis(50);
const LEASE: Duration = Duration::from_millis(600);
const TICK: Duration = Duration::from_millis(8);

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Step {
    /// Delay from foreground readiness or the preceding validated ACK.
    pub wait_ms: u16,
    pub action: Action,
}

pub struct Destination {
    pub hwnd: usize,
    pub pid: u32,
    pub birth: String,
    pub title: String,
    pub path: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PlanInfo {
    pub total_ms: u64,
    pub max_hold_ms: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bounds {
    pub duration_ms: u64,
    pub limits: Limits,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct HoldSet {
    keys: Vec<u8>,
    button: u8,
}

impl HoldSet {
    fn from_stroke(stroke: &wire::Stroke) -> Self {
        let mut keys: Vec<u8> = stroke
            .usages
            .iter()
            .copied()
            .filter(|&key| key != 0)
            .collect();
        keys.sort_unstable();
        Self {
            keys,
            button: stroke.button,
        }
    }

    fn empty(&self) -> bool {
        self.keys.is_empty() && self.button == 0
    }

    fn label(&self) -> String {
        let mut fields: Vec<String> = self
            .keys
            .iter()
            .map(|&usage| {
                wire::KEYS
                    .iter()
                    .find(|entry| entry.1 == usage)
                    .map(|entry| entry.0.to_string())
                    .unwrap_or_else(|| format!("usage-{usage}"))
            })
            .collect();
        if self.button != 0 {
            let name = wire::BUTTONS
                .iter()
                .find(|entry| entry.1 == self.button)
                .map(|entry| entry.0)
                .unwrap_or("button");
            fields.push(format!("鼠标 {name}"));
        }
        if fields.is_empty() {
            "空集合".into()
        } else {
            fields.join("+")
        }
    }
}

fn action_budget(action: &Action, stroke: &wire::Stroke) -> u64 {
    if matches!(action, Action::State { .. }) {
        0
    } else {
        stroke.budget()
    }
}

fn inspect_plan(steps: &[Step], duration_ms: u64, limits: Limits) -> Result<PlanInfo> {
    if steps.is_empty() || steps.len() > MAX_STEPS || steps.len() > usize::from(limits.max_actions)
    {
        return Err(format!(
            "每轮测试需要 1–{} 步",
            usize::from(limits.max_actions).min(MAX_STEPS)
        ));
    }
    if !(MIN_DURATION_MS..=MAX_DURATION_MS).contains(&duration_ms) {
        return Err("本轮时长应在 1–120 秒内".into());
    }
    if duration_ms > limits.max_run_ms {
        return Err(format!(
            "当前固件单轮最长 {} ms，不能按 {} ms 执行",
            limits.max_run_ms, duration_ms
        ));
    }

    let actions: Vec<Action> = steps.iter().map(|step| step.action.clone()).collect();
    validate_link_plan(&actions, steps.len() as u8, duration_ms, limits)?;

    let mut strokes = Vec::with_capacity(steps.len());
    for step in steps {
        let stroke = step.action.stroke()?;
        match &step.action {
            Action::Stroke(g) => {
                if g.twice || matches!(g.pointer, Pointer::Recognition) {
                    return Err("测试不能读取识别框。连按请复制为两步并设置间隔".into());
                }
            }
            Action::State { .. } => {}
            _ => return Err("测试动作格式错误".into()),
        }
        strokes.push(stroke);
    }

    let mut unique = BTreeSet::new();
    for stroke in &strokes {
        unique.insert(stroke.encode().to_string());
    }
    if unique.len() > limits.max_patterns {
        return Err(format!(
            "唯一动作模板超过当前固件上限 {} 项",
            limits.max_patterns
        ));
    }

    let mut timeline: u64 = 0;
    let mut segment: u64 = 0;
    let mut max_hold: u64 = 0;
    let mut held: Option<(HoldSet, wire::Stroke)> = None;

    for (index, (step, stroke)) in steps.iter().zip(strokes.iter()).enumerate() {
        if step.wait_ms > 10_000 {
            return Err("单次等待应在 0–10000 ms 内".into());
        }
        let wait = u64::from(step.wait_ms);
        let budget = action_budget(&step.action, stroke);
        if held.is_some() {
            segment = segment.checked_add(wait).ok_or("计划时长溢出")?;
            if segment > limits.max_hold_ms {
                return Err(format!(
                    "连续保持超过当前固件上限 {} ms",
                    limits.max_hold_ms
                ));
            }
        }
        timeline = timeline
            .checked_add(wait)
            .and_then(|time| time.checked_add(budget))
            .ok_or("计划时长溢出")?;

        if let Action::State { .. } = &step.action {
            let next = HoldSet::from_stroke(stroke);
            let previous_empty = held.as_ref().is_none_or(|(set, _)| set.empty());
            if next.empty() {
                if previous_empty {
                    return Err("无效的保持轨迹：空状态不能重复释放".into());
                }
                max_hold = max_hold.max(segment);
                segment = 0;
                held = None;
            } else {
                if held.as_ref().is_some_and(|(set, _)| set == &next) {
                    return Err("无效的保持轨迹：重复或无变化的保持动作".into());
                }
                if previous_empty {
                    segment = 0;
                }
                held = Some((next, *stroke));
            }
        } else if let Some((_, held_stroke)) = &held {
            if !stroke.compatible_with_held(held_stroke) {
                return Err(format!(
                    "第 {} 步与当前保持状态冲突，不能叠加已按住的键、修饰键或不兼容指针动作",
                    index + 1
                ));
            }
            segment = segment.checked_add(budget).ok_or("保持时长溢出")?;
            if segment > limits.max_hold_ms {
                return Err(format!(
                    "连续保持超过当前固件上限 {} ms",
                    limits.max_hold_ms
                ));
            }
        }
    }

    if let Some((set, _)) = &held {
        return Err(format!(
            "计划结束前必须释放全部保持状态（仍按住 {}）",
            set.label()
        ));
    }
    if timeline
        .checked_add(1000)
        .is_none_or(|total| total > duration_ms)
    {
        return Err(format!(
            "本轮超过 {} ms，含每次定位预留的 1200 ms 与 1000 ms 余量",
            duration_ms
        ));
    }
    Ok(PlanInfo {
        total_ms: timeline,
        max_hold_ms: max_hold.max(segment),
    })
}

pub fn validate_for(steps: &[Step], duration_ms: u64, limits: Limits) -> Result<u64> {
    Ok(inspect_plan(steps, duration_ms, limits)?.total_ms)
}

/// V2-compatible validation retained for the original fixed-length custom tests.
pub fn validate(steps: &[Step]) -> Result<u64> {
    validate_for(steps, DEFAULT_DURATION_MS, V2_LIMITS)
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldReport {
    pub keys: Vec<String>,
    pub button: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub step: usize,
    pub wait_ms: f64,
    pub elapsed_ms: f64,
    pub events: Option<usize>,
    pub position: Option<[i32; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<HeldReport>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effect: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub phase: &'static str,
    pub step: usize,
    pub detail: String,
    pub rows: Vec<Receipt>,
    pub done: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<HeldReport>,
}

pub struct Trial {
    stopped: AtomicBool,
    last_client: Mutex<Instant>,
    state: Mutex<Status>,
}
impl Trial {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            stopped: AtomicBool::new(false),
            last_client: Mutex::new(Instant::now()),
            state: Mutex::new(Status {
                phase: "confirm",
                step: 0,
                detail: "请在专窗核对目标与动作后点「开始实测」".into(),
                rows: Vec::with_capacity(MAX_STEPS),
                done: false,
                state: Some(HeldReport {
                    keys: Vec::new(),
                    button: None,
                }),
            }),
        })
    }
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
    }
    fn live_at(&self, now: Instant) -> bool {
        !self.stopped.load(Ordering::Acquire)
            && self
                .last_client
                .lock()
                .is_ok_and(|last| now.saturating_duration_since(*last) < LEASE)
    }
    pub fn poll(&self) -> Result<Status> {
        let mut last = self.last_client.lock().map_err(|_| "测试已失效")?;
        let now = Instant::now();
        if now.duration_since(*last) >= LEASE {
            self.stop();
        } else {
            *last = now;
        }
        drop(last);
        Ok(self.state.lock().map_err(|_| "测试状态异常")?.clone())
    }
    fn update(&self, phase: &'static str, step: usize, detail: &str) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.phase = phase;
        state.step = step;
        state.detail = detail.into();
    }
    fn set_state(&self, held: &HeldState) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.state = Some(held.report());
    }
    pub fn finish(&self, result: Result<()>, external: bool) {
        self.stop();
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.done = true;
        state.state = Some(HeldReport {
            keys: Vec::new(),
            button: None,
        });
        match result {
            Ok(()) => {
                state.phase = "completed";
                state.detail = if external {
                    "设备已确认释放。请在目标窗口核对实际效果".into()
                } else {
                    "已核对专窗收到的事件和释放状态".into()
                };
            }
            Err(msg) => {
                state.phase = "stopped";
                state.detail = msg;
            }
        }
    }
    fn available(&self, owner: usize) -> Result<()> {
        if !self.live_at(Instant::now())
            || unsafe { IsWindowVisible(owner as HWND) == 0 || IsIconic(owner as HWND) != 0 }
        {
            self.stop();
            return Err("已停止测试，界面关闭、急停或心跳中断".into());
        }
        Ok(())
    }
}

fn clean(s: &str) -> String {
    s.chars()
        .filter(|c| {
            !c.is_control() && !matches!(*c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .collect()
}

fn confirm_label(action: &Action) -> String {
    match action {
        Action::State { keys, button } => {
            let mut fields: Vec<String> = keys.clone();
            if let Some(button) = button {
                fields.push(format!("鼠标 {button}"));
            }
            if fields.is_empty() {
                "状态：全部释放（清空保持集合）".into()
            } else {
                format!("状态保持：{}（绝对替换）", fields.join("+"))
            }
        }
        _ => action.label(),
    }
}

fn hold_trajectory(steps: &[Step]) -> String {
    steps
        .iter()
        .filter_map(|step| match &step.action {
            Action::State { keys, button } => {
                let mut fields: Vec<String> = keys.clone();
                if let Some(button) = button {
                    fields.push(format!("鼠标 {button}"));
                }
                Some(if fields.is_empty() {
                    "全部释放".to_string()
                } else {
                    fields.join("+")
                })
            }
            _ => None,
        })
        .collect::<Vec<_>>()
        .join(" → ")
}

fn describe(
    serial: &str,
    steps: &[Step],
    duration_ms: u64,
    plan: &PlanInfo,
    dest: Option<&Destination>,
) -> (String, String) {
    let suffix = &serial[12..];
    let (target, hint, mut body) = if let Some(d) = dest {
        let name = d.path.rsplit(['\\', '/']).next().unwrap_or("");
        (
            format!(
                "{}  ·  PID {}",
                clean(name).chars().take(30).collect::<String>(),
                d.pid
            ),
            "将在目标程序产生真实输入。点开始后请在 10 秒内切到指定窗口。",
            format!(
                "{}\n{}  ·  窗口 {}\n",
                clean(&d.path),
                clean(&d.title).chars().take(130).collect::<String>(),
                d.hwnd
            ),
        )
    } else {
        (
            "本机测试专窗".into(),
            "将产生真实输入。点开始后松开键鼠，保持本窗口在前台。",
            String::new(),
        )
    };
    body.push_str(&format!(
        "本轮上限 {:.1} 秒，最多 {} 步；可随时停止并立即释放全部保持键。\n",
        duration_ms as f64 / 1000.0,
        steps.len()
    ));
    body.push_str(&format!(
        "计划含等待与定位共 {:.1} 秒",
        plan.total_ms as f64 / 1000.0
    ));
    if plan.max_hold_ms > 0 {
        body.push_str(&format!(
            "；最长连续保持 {:.1} 秒",
            plan.max_hold_ms as f64 / 1000.0
        ));
    }
    body.push_str("。\n");
    let trajectory = hold_trajectory(steps);
    if !trajectory.is_empty() {
        body.push_str(&format!("保持轨迹：{trajectory}\n"));
    }
    body.push('\n');
    for (i, step) in steps.iter().enumerate() {
        body.push_str(&format!(
            "{}. {} {} ms   {}\n",
            i + 1,
            if i == 0 { "等待" } else { "间隔" },
            step.wait_ms,
            confirm_label(&step.action)
        ));
    }
    (
        format!(
            "自定义测试   ·   设备 {suffix}   ·   {target}\n{hint}\n切走即停，按 Esc 或 Ctrl + Alt + F10 可停止。"
        ),
        body,
    )
}

fn elapsed_ms(d: Duration) -> f64 {
    (d.as_secs_f64() * 100_000.0).round() / 100.0
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct HeldState {
    keys: BTreeMap<i32, String>,
    button: Option<(i32, String)>,
}

impl HeldState {
    fn from_action(action: &Action) -> Option<Self> {
        let Action::State { keys, button } = action else {
            return None;
        };
        let mut out = Self::default();
        for key in keys {
            let id = key_id(key);
            if id != 0 {
                out.keys.insert(id, key.clone());
            }
        }
        if let Some(button) = button {
            let id = button_id(button);
            if id != 0 {
                out.button = Some((id, button.clone()));
            }
        }
        Some(out)
    }

    fn empty(&self) -> bool {
        self.keys.is_empty() && self.button.is_none()
    }

    fn contains(&self, id: i32) -> bool {
        self.keys.contains_key(&id) || self.button.as_ref().is_some_and(|(bit, _)| *bit == id)
    }

    fn label(&self) -> String {
        let mut fields: Vec<String> = self.keys.values().cloned().collect();
        if let Some((_, name)) = &self.button {
            fields.push(format!("鼠标 {name}"));
        }
        if fields.is_empty() {
            "空集合".into()
        } else {
            fields.join("+")
        }
    }

    fn report(&self) -> HeldReport {
        HeldReport {
            keys: self.keys.values().cloned().collect(),
            button: self.button.as_ref().map(|(_, name)| name.clone()),
        }
    }
}

fn delta_events(previous: &HeldState, next: &HeldState) -> Vec<i32> {
    let mut events = Vec::new();
    for &id in previous.keys.keys() {
        if !next.keys.contains_key(&id) {
            events.push(-id);
        }
    }
    for &id in next.keys.keys() {
        if !previous.keys.contains_key(&id) {
            events.push(id);
        }
    }
    let old_button = previous.button.as_ref().map(|(id, _)| *id);
    let new_button = next.button.as_ref().map(|(id, _)| *id);
    if old_button != new_button {
        if let Some(id) = old_button {
            events.push(-id);
        }
        if let Some(id) = new_button {
            events.push(id);
        }
    }
    events.sort_unstable();
    events
}

fn state_effect(previous: &HeldState, next: &HeldState) -> String {
    if next.empty() {
        return "全部释放".into();
    }
    if previous.empty() {
        return format!("保持 {}", next.label());
    }
    let old_button = previous.button.as_ref().map(|(id, _)| *id);
    let new_button = next.button.as_ref().map(|(id, _)| *id);
    let mut added: Vec<String> = next
        .keys
        .iter()
        .filter(|(id, _)| !previous.keys.contains_key(id))
        .map(|(_, name)| name.clone())
        .collect();
    let mut removed: Vec<String> = previous
        .keys
        .iter()
        .filter(|(id, _)| !next.keys.contains_key(id))
        .map(|(_, name)| name.clone())
        .collect();
    if old_button != new_button {
        if let Some((_, name)) = &previous.button {
            removed.push(format!("鼠标 {name}"));
        }
        if let Some((_, name)) = &next.button {
            added.push(format!("鼠标 {name}"));
        }
    }
    match (added.is_empty(), removed.is_empty()) {
        (false, true) => format!("叠加 {}", added.join("+")),
        (true, false) => format!("松开 {}，继续保持 {}", removed.join("+"), next.label()),
        _ => format!("切换保持为 {}", next.label()),
    }
}

fn controls_for_action(action: &Action, out: &mut BTreeSet<i32>) {
    match action {
        Action::State { keys, button } => {
            for key in keys {
                let id = key_id(key);
                if id > 0 {
                    out.insert(id);
                }
            }
            if let Some(button) = button {
                let id = button_id(button);
                if id > 0 {
                    out.insert(id);
                }
            }
        }
        Action::Stroke(g) => {
            for key in g.keys.iter().chain(&g.held) {
                let id = key_id(key);
                if id > 0 {
                    out.insert(id);
                }
            }
            if let Some(button) = &g.button {
                let id = button_id(button);
                if id > 0 {
                    out.insert(id);
                }
            }
        }
        _ => {}
    }
}

fn target_foreground(hwnd: usize) -> bool {
    let hwnd = hwnd as HWND;
    unsafe {
        !hwnd.is_null()
            && GetForegroundWindow() == hwnd
            && IsWindowVisible(hwnd) != 0
            && IsIconic(hwnd) == 0
    }
}

fn ensure_foreground(panel: Option<&Panel>, target: Option<&Destination>) -> Result<()> {
    if let Some(panel) = panel {
        panel.require_foreground()?;
    } else if let Some(target) = target {
        if !target_foreground(target.hwnd) {
            return Err("目标窗口失去前台，已停止".into());
        }
    }
    Ok(())
}

fn renewal_permitted(held: bool, live: bool, foreground: bool) -> bool {
    held && live && foreground
}

fn renew_if_due(
    worker: &Worker,
    held: bool,
    control: &Trial,
    owner: usize,
    panel: Option<&Panel>,
    target: Option<&Destination>,
    next: &mut Instant,
) -> Result<()> {
    if !held {
        return Ok(());
    }
    let now = Instant::now();
    if now < *next {
        return Ok(());
    }
    let live = control.available(owner).is_ok();
    let foreground = ensure_foreground(panel, target).is_ok();
    if !renewal_permitted(true, live, foreground) {
        control.available(owner)?;
        ensure_foreground(panel, target)?;
        return Err("保持期间界面或目标窗口失去授权".into());
    }
    worker.renew_state()?;
    *next = Instant::now() + RENEW_EVERY;
    Ok(())
}

fn check_pad(
    panel: &Panel,
    action: &Action,
    expected_events: &[i32],
    origin: [i32; 2],
    events: &mut [i32],
) -> Result<Option<[i32; 2]>> {
    events.sort_unstable();
    if events != expected_events {
        return Err("专窗事件与设置不同，请检查键盘布局、小键盘和输入法".into());
    }
    let Action::Stroke(g) = action else {
        return Ok(None);
    };
    let goal = match g.pointer {
        Pointer::Client { x, y } | Pointer::Drag { x, y } => [x, y],
        Pointer::Relative { x, y } | Pointer::DragBy { x, y } => [origin[0] + x, origin[1] + y],
        _ => return Ok(None),
    };
    let actual = panel.point()?;
    if goal.iter().zip(actual).any(|(a, b)| a.abs_diff(b) > 1) {
        return Err("专窗落点偏离".into());
    }
    Ok(Some(actual))
}

fn pump(panel: Option<&Panel>, events: &mut Vec<i32>, worker: &Worker) -> Result<bool> {
    if let Some(p) = panel {
        p.pump(events)?;
    }
    let state: WorkerState = worker.poll()?;
    if state.stopped {
        return Err(state.message);
    }
    Ok(state.ready)
}

fn wait_released(
    all_controls: &BTreeSet<i32>,
    held: &HeldState,
    check: &mut impl FnMut(&mut Vec<i32>) -> Result<bool>,
    renew: &mut impl FnMut() -> Result<()>,
    events: &mut Vec<i32>,
) -> Result<()> {
    let deadline = Instant::now() + Duration::from_millis(45);
    loop {
        if !check(events)? {
            return Err("设备尚未就绪".into());
        }
        if !events.is_empty() {
            return Err("释放校验时收到额外输入".into());
        }
        renew()?;
        let down = all_controls
            .iter()
            .copied()
            .any(|id| !held.contains(id) && control_down(id));
        if !down {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err("系统未确认按键或鼠标已释放，已停止".into());
        }
        thread::sleep(Duration::from_millis(1));
    }
}

pub fn execute(
    control: Arc<Trial>,
    serial: String,
    steps: Vec<Step>,
    bounds: Bounds,
    owner: usize,
    target: Option<Destination>,
    recheck: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let plan = inspect_plan(&steps, bounds.duration_ms, bounds.limits)?;
    if serial.len() != 16 || !serial.bytes().all(|b| b.is_ascii_hexdigit()) || owner == 0 {
        return Err("无效的设备或主窗口".into());
    }
    control.available(owner)?;
    let dialog = Panel::new(owner as HWND)?;
    let (heading, body) = describe(&serial, &steps, bounds.duration_ms, &plan, target.as_ref());
    dialog.confirm_steps(&heading, &body, || control.available(owner))?;
    recheck()?;
    control.available(owner)?;
    dialog.require_foreground()?;
    let (panel, hwnd, pid, birth) = if let Some(t) = &target {
        if t.hwnd == 0 || t.pid == 0 || t.pid == std::process::id() {
            return Err("无效的测试窗口".into());
        }
        drop(dialog);
        control.update(
            "focus",
            0,
            "请在 10 秒内切到选中的目标窗口，保持前台并松开键鼠",
        );
        (None, t.hwnd, t.pid, t.birth.clone())
    } else {
        dialog.point().map_err(|_| "请把指针留在测试专窗内")?;
        dialog.display("正在核对专窗与设备，请勿切换窗口。");
        let hwnd = dialog.hwnd as usize;
        (Some(dialog), hwnd, std::process::id(), birth()?)
    };
    let actions: Vec<Action> = steps.iter().map(|step| step.action.clone()).collect();
    let watcher = Arc::clone(&control);
    let worker = Worker::launch_bounded(
        Permit {
            serial,
            hwnd,
            pid,
            birth,
            actions,
            limit: steps.len() as u8,
        },
        bounds.duration_ms,
        move || watcher.available(owner).is_ok(),
    )?;
    let mut events = Vec::with_capacity(16);
    let mut check = |events: &mut Vec<i32>| -> Result<bool> {
        control.available(owner)?;
        pump(panel.as_ref(), events, &worker)
    };
    while !check(&mut events)? {
        thread::sleep(TICK);
    }
    let mut all_controls = BTreeSet::new();
    for step in &steps {
        controls_for_action(&step.action, &mut all_controls);
    }
    let mut held_state = HeldState::default();
    let mut next_renew = Instant::now() + RENEW_EVERY;
    let mut checkpoint = Instant::now();
    for (index, step) in steps.iter().enumerate() {
        let number = index + 1;
        let action = &step.action;
        let held_before = held_state.clone();
        let held_now = !held_before.empty();
        let waiting_detail = if held_now {
            format!("保持 {} 中，等待下一步", held_before.label())
        } else if index == 0 {
            "目标已就绪，等待首步".into()
        } else {
            "正在等待下一步".into()
        };
        control.update("waiting", number, &waiting_detail);
        if let Some(p) = panel.as_ref() {
            p.display(&format!(
                "{number} / {}    {}\n\n{}",
                steps.len(),
                action.label(),
                if step.wait_ms > 0 {
                    format!("等待 {} ms", step.wait_ms)
                } else {
                    String::new()
                }
            ));
        }
        let deadline = checkpoint + Duration::from_millis(step.wait_ms.into());
        loop {
            check(&mut events)?;
            ensure_foreground(panel.as_ref(), target.as_ref())?;
            if !events.is_empty() {
                return Err("测试等待时收到额外输入或失去授权".into());
            }
            renew_if_due(
                &worker,
                held_now,
                &control,
                owner,
                panel.as_ref(),
                target.as_ref(),
                &mut next_renew,
            )?;
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            thread::sleep(remaining.min(TICK));
        }

        let origin = if let Some(p) = panel.as_ref() {
            p.point()?
        } else {
            [0, 0]
        };
        let state_next = HeldState::from_action(action);
        let expected_delta = match (&state_next, action) {
            (Some(next), _) => delta_events(&held_before, next),
            (None, Action::Stroke(g)) => expected(g),
            _ => return Err("动作格式无效".into()),
        };
        let effect = match (&state_next, action) {
            (Some(next), _) => Some(state_effect(&held_before, next)),
            (None, _) if held_now => Some(format!("保持中叠加短按 {}", action.label())),
            _ => None,
        };
        let dispatch_detail = match (&state_next, held_now) {
            (Some(next), _) if next.empty() => "正在释放全部保持",
            (Some(_), _) if held_now => "正在更新保持状态",
            (Some(_), _) => "正在建立保持状态",
            (None, true) => "正在保持中叠加短按，等待回执",
            _ => "正在执行，等待设备释放确认",
        };
        control.update("running", number, dispatch_detail);
        let start = Instant::now();
        let wait = start.saturating_duration_since(checkpoint);
        let rx = worker.submit(action.clone())?;
        let timeout = Duration::from_millis(action_budget(action, &action.stroke()?) + 700);
        // A state switch/release is acknowledged in a few milliseconds. Do not
        // race a renewal against a new state ACK; ordinary overlays can run for
        // hundreds of milliseconds and keep renewing throughout.
        let renew_during_ack = held_now && state_next.is_none();
        loop {
            check(&mut events)?;
            ensure_foreground(panel.as_ref(), target.as_ref())?;
            renew_if_due(
                &worker,
                renew_during_ack,
                &control,
                owner,
                panel.as_ref(),
                target.as_ref(),
                &mut next_renew,
            )?;
            if start.elapsed() > timeout {
                return Err("设备回执超时，本轮已停止".into());
            }
            match rx.recv_timeout(TICK) {
                Ok(result) if result.as_ref().is_ok_and(|seq| usize::from(*seq) == number) => break,
                Ok(Err(e)) => return Err(e),
                Ok(Ok(_)) => return Err("设备回执序号不符".into()),
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => {
                    check(&mut events)?;
                    return Err("设备已断开".into());
                }
            }
        }
        checkpoint = Instant::now();
        if let Some(next) = state_next {
            held_state = next;
            if !held_state.empty() {
                next_renew = Instant::now() + RENEW_EVERY;
            }
            control.set_state(&held_state);
        }
        let held_after = !held_state.empty();
        let expected_count = expected_delta.len();
        if let Some(p) = panel.as_ref() {
            loop {
                check(&mut events)?;
                ensure_foreground(panel.as_ref(), target.as_ref())?;
                renew_if_due(
                    &worker,
                    held_after,
                    &control,
                    owner,
                    panel.as_ref(),
                    target.as_ref(),
                    &mut next_renew,
                )?;
                if events.len() >= expected_count
                    || checkpoint.elapsed() >= Duration::from_millis(60)
                {
                    break;
                }
                thread::sleep(Duration::from_millis(1));
            }
            let position = check_pad(p, action, &expected_delta, origin, &mut events)?;
            events.clear();
            if let Some(effect) = &effect {
                let detail = if held_after {
                    format!("设备已确认：{effect}；持续保持中")
                } else {
                    format!("设备已确认：{effect}")
                };
                control.update("running", number, &detail);
            } else if held_after {
                let detail = format!("设备已确认；持续保持 {}", held_state.label());
                control.update("running", number, &detail);
            }
            let mut renew_closure = || {
                renew_if_due(
                    &worker,
                    held_after,
                    &control,
                    owner,
                    panel.as_ref(),
                    target.as_ref(),
                    &mut next_renew,
                )
            };
            wait_released(
                &all_controls,
                &held_state,
                &mut check,
                &mut renew_closure,
                &mut events,
            )?;
            control
                .state
                .lock()
                .map_err(|_| "测试状态异常")?
                .rows
                .push(Receipt {
                    step: number,
                    wait_ms: elapsed_ms(wait),
                    elapsed_ms: elapsed_ms(checkpoint.saturating_duration_since(start)),
                    events: Some(expected_count),
                    position,
                    state: Some(held_state.report()),
                    effect,
                });
        } else {
            check(&mut events)?;
            if !events.is_empty() {
                return Err("外部窗口模式出现意外本地事件".into());
            }
            if let Some(effect) = &effect {
                let detail = if held_after {
                    format!("设备已确认：{effect}；持续保持中")
                } else {
                    format!("设备已确认：{effect}")
                };
                control.update("running", number, &detail);
            }
            control
                .state
                .lock()
                .map_err(|_| "测试状态异常")?
                .rows
                .push(Receipt {
                    step: number,
                    wait_ms: elapsed_ms(wait),
                    elapsed_ms: elapsed_ms(checkpoint.saturating_duration_since(start)),
                    events: None,
                    position: None,
                    state: Some(held_state.report()),
                    effect,
                });
        }
    }
    if let Some(p) = panel.as_ref() {
        let deadline = Instant::now() + Duration::from_millis(45);
        loop {
            check(&mut events)?;
            ensure_foreground(Some(p), target.as_ref())?;
            if !events.is_empty() {
                return Err("试验结束时收到额外输入".into());
            }
            let down = all_controls.iter().copied().any(control_down);
            if !down {
                break;
            }
            if Instant::now() >= deadline {
                return Err("试验结束时仍有按键或鼠标未释放".into());
            }
            thread::sleep(Duration::from_millis(1));
        }
    }
    worker.stop();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{pad, Gesture, V3_LIMITS};

    fn press(wait_ms: u16, hold_ms: u16) -> Step {
        Step {
            wait_ms,
            action: Action::Stroke(Gesture {
                keys: vec!["Space".into()],
                hold_ms,
                ..Gesture::default()
            }),
        }
    }
    fn state(wait_ms: u16, keys: &[&str], button: Option<&str>) -> Step {
        Step {
            wait_ms,
            action: Action::State {
                keys: keys.iter().map(|key| (*key).into()).collect(),
                button: button.map(Into::into),
            },
        }
    }
    fn hold_right() -> Step {
        state(0, &["ArrowRight"], None)
    }
    fn release_all() -> Step {
        state(0, &[], None)
    }

    #[test]
    fn finite_custom_sequence_counts_each_gap_and_reserves_pointer_time() {
        let mut steps = vec![press(300, 60), press(200, 120)];
        assert_eq!(validate(&steps), Ok(680));
        if let Action::Stroke(g) = &mut steps[1].action {
            g.pointer = Pointer::Relative { x: -10, y: 0 };
        }
        assert_eq!(validate(&steps), Ok(1880));
        let exact = vec![press(10000, 3000), press(10000, 3000), press(0, 3000)];
        assert_eq!(validate(&exact), Ok(29000));
        let mut excessive = exact.clone();
        excessive[2].wait_ms = 1;
        assert!(validate(&excessive).is_err());
        assert!(validate(&[press(10_001, 30)]).is_err());
        assert!(validate(&vec![press(0, 30); 6]).is_err());
        assert!(validate(&vec![press(0, 30); 5]).is_ok());
        assert!(validate(&[]).is_err());
    }

    #[test]
    fn trial_rejects_unknown_actions_unbound_aim_and_hidden_repetitions() {
        assert!(validate(&[press(0, 0)]).is_err());
        for g in [
            Gesture {
                button: Some("left".into()),
                pointer: Pointer::Recognition,
                ..Gesture::default()
            },
            Gesture {
                keys: vec!["KeyX".into()],
                twice: true,
                ..Gesture::default()
            },
            Gesture {
                keys: vec!["AltLeft".into(), "Tab".into()],
                ..Gesture::default()
            },
            Gesture {
                keys: vec!["MetaLeft".into()],
                ..Gesture::default()
            },
        ] {
            assert!(validate(&[Step {
                wait_ms: 0,
                action: Action::Stroke(g)
            }])
            .is_err());
        }
        let mut request = serde_json::json!({"waitMs":0,"action":press(0,60).action});
        assert!(serde_json::from_value::<Step>(request.clone()).is_ok());
        for x in [
            serde_json::json!(-1),
            serde_json::json!(1.5),
            serde_json::json!(null),
            serde_json::json!(65536),
        ] {
            request["waitMs"] = x;
            assert!(serde_json::from_value::<Step>(request.clone()).is_err());
        }
        request["waitMs"] = serde_json::json!(1);
        request["repeat"] = serde_json::json!(4);
        assert!(serde_json::from_value::<Step>(request).is_err());
    }

    #[test]
    fn v3_long_hold_overlay_and_ordered_state_release_validate() {
        let mut overlay_then_release = vec![
            hold_right(),
            Step {
                wait_ms: 1500,
                action: Action::Stroke(Gesture {
                    keys: vec!["KeyX".into()],
                    hold_ms: 90,
                    ..Gesture::default()
                }),
            },
            state(1700, &[], None),
        ];
        let plan = inspect_plan(&overlay_then_release, 120_000, V3_LIMITS).unwrap();
        assert_eq!(plan.total_ms, 1500 + 90 + 1700);
        assert!(plan.max_hold_ms > 3000);
        assert_eq!(
            validate_for(&overlay_then_release, 120_000, V3_LIMITS),
            Ok(3290)
        );

        overlay_then_release[2].wait_ms = 1701;
        assert!(validate_for(&overlay_then_release, 120_000, V3_LIMITS).is_ok());

        let state_trajectory = vec![
            hold_right(),
            state(1000, &["ArrowRight", "KeyX"], None),
            state(1200, &["ArrowRight"], None),
            state(900, &[], None),
        ];
        let plan = inspect_plan(&state_trajectory, 120_000, V3_LIMITS).unwrap();
        assert_eq!(plan.total_ms, 3100);
        assert_eq!(plan.max_hold_ms, 3100);

        let holds: Vec<HeldState> = state_trajectory
            .iter()
            .map(|step| HeldState::from_action(&step.action).unwrap())
            .collect();
        assert_eq!(state_effect(&holds[0], &holds[1]), "叠加 KeyX");
        assert!(state_effect(&holds[1], &holds[2]).contains("松开 KeyX"));
        assert_eq!(state_effect(&holds[2], &holds[3]), "全部释放");
        assert_eq!(delta_events(&holds[0], &holds[1]), vec![key_id("KeyX")]);
        assert_eq!(delta_events(&holds[1], &holds[2]), vec![-key_id("KeyX")]);
        assert_eq!(
            delta_events(&holds[2], &holds[3]),
            vec![-key_id("ArrowRight")]
        );
    }

    #[test]
    fn state_trajectory_rejects_noop_conflict_unreleased_and_overlong_hold() {
        assert!(validate_for(&[release_all()], 120_000, V3_LIMITS).is_err());
        assert!(validate_for(
            &[hold_right(), state(10, &["ArrowRight"], None)],
            120_000,
            V3_LIMITS
        )
        .is_err());
        assert!(validate_for(
            &[hold_right(), release_all(), release_all()],
            120_000,
            V3_LIMITS
        )
        .is_err());
        assert!(validate_for(&[hold_right()], 120_000, V3_LIMITS).is_err());
        assert!(validate_for(&[hold_right(), press(100, 30)], 120_000, V3_LIMITS).is_err());
        for g in [
            Gesture {
                keys: vec!["ArrowRight".into()],
                ..Gesture::default()
            },
            Gesture {
                keys: vec!["ControlLeft".into(), "ArrowDown".into()],
                ..Gesture::default()
            },
        ] {
            let conflict = vec![
                hold_right(),
                Step {
                    wait_ms: 100,
                    action: Action::Stroke(g),
                },
                release_all(),
            ];
            assert!(validate_for(&conflict, 120_000, V3_LIMITS).is_err());
        }
        let long = vec![
            hold_right(),
            Step {
                wait_ms: 10000,
                action: Action::Stroke(Gesture {
                    keys: vec!["Space".into()],
                    hold_ms: 3000,
                    ..Gesture::default()
                }),
            },
            Step {
                wait_ms: 10000,
                action: Action::Stroke(Gesture {
                    keys: vec!["Space".into()],
                    hold_ms: 3000,
                    ..Gesture::default()
                }),
            },
            Step {
                wait_ms: 10000,
                action: Action::Stroke(Gesture {
                    keys: vec!["Space".into()],
                    hold_ms: 3000,
                    ..Gesture::default()
                }),
            },
            release_all(),
        ];
        assert!(validate_for(&long, 120_000, V3_LIMITS).is_err());
    }

    #[test]
    fn v3_budget_templates_and_duration_follow_actual_limits() {
        assert!(validate_for(&vec![press(0, 60); 64], 120_000, V3_LIMITS).is_ok());
        assert!(validate_for(&vec![press(0, 60); 65], 120_000, V3_LIMITS).is_err());
        assert!(validate_for(&vec![press(0, 30); 64], 1000, V3_LIMITS).is_err());
        assert!(validate_for(&[press(0, 60)], 999, V3_LIMITS).is_err());
        assert!(validate_for(&[press(0, 60)], 120_001, V3_LIMITS).is_err());
        assert!(validate_for(&[press(0, 60)], 120_000, V3_LIMITS).is_ok());

        let mut many_templates = Vec::new();
        for hold in 30..=50 {
            many_templates.push(Step {
                wait_ms: 0,
                action: Action::Stroke(Gesture {
                    keys: vec!["KeyX".into()],
                    hold_ms: hold,
                    ..Gesture::default()
                }),
            });
        }
        assert!(validate_for(&many_templates, 120_000, V3_LIMITS).is_err());

        let mut pointer = press(0, 60);
        if let Action::Stroke(g) = &mut pointer.action {
            g.pointer = Pointer::Relative { x: 10, y: 0 };
        }
        assert_eq!(validate_for(&[pointer.clone()], 2260, V3_LIMITS), Ok(1260));
        assert!(validate_for(&[pointer], 2259, V3_LIMITS).is_err());
    }

    #[test]
    fn v2_regression_rejects_v3_state_duration_and_sixth_step() {
        assert!(validate_for(&[hold_right(), release_all()], 30_000, V2_LIMITS).is_err());
        assert!(validate_for(&[press(0, 60)], 30_001, V2_LIMITS).is_err());
        assert!(validate_for(&[press(0, 60)], 30_000, V2_LIMITS).is_ok());
        assert!(validate_for(&vec![press(0, 30); 6], 30_000, V2_LIMITS).is_err());
        assert!(validate_for(&vec![press(0, 30); 5], 30_000, V2_LIMITS).is_ok());
    }

    #[test]
    fn state_events_filter_repeats_and_keep_incremental_down_up_order() {
        assert_eq!(pad::key_event(true, 1 << 30), 0);
        assert_eq!(pad::key_event(true, 0), 1);
        assert_eq!(pad::key_event(false, 1 << 30), -1);
        let right = HeldState::from_action(&hold_right().action).unwrap();
        let with_x =
            HeldState::from_action(&state(0, &["ArrowRight", "KeyX"], None).action).unwrap();
        assert_eq!(
            delta_events(&HeldState::default(), &right),
            vec![key_id("ArrowRight")]
        );
        assert_eq!(delta_events(&right, &with_x), vec![key_id("KeyX")]);
        assert_eq!(delta_events(&with_x, &right), vec![-key_id("KeyX")]);
        assert_eq!(
            delta_events(&right, &HeldState::default()),
            vec![-key_id("ArrowRight")]
        );
    }

    #[test]
    fn native_state_report_matches_trial_status_and_receipt_shape() {
        let held = HeldState::from_action(
            &state(0, &["ArrowRight", "KeyX"], Some("left")).action,
        )
        .unwrap();
        let report = held.report();
        assert_eq!(report.keys, vec!["ArrowRight", "KeyX"]);
        assert_eq!(report.button.as_deref(), Some("left"));
        let keys_only = HeldState::from_action(&state(0, &["ArrowRight", "KeyX"], None).action)
            .unwrap();
        assert_eq!(held.label(), "ArrowRight+KeyX+鼠标 left");
        assert_eq!(state_effect(&keys_only, &held), "叠加 鼠标 left");
        assert!(state_effect(&held, &keys_only).contains("松开 鼠标 left"));
        let trial = Trial::new();
        let value = serde_json::to_value(trial.poll().unwrap()).unwrap();
        assert_eq!(value["state"]["keys"], serde_json::json!([]));
        assert!(value["state"]["button"].is_null());
        let receipt = Receipt {
            step: 1,
            wait_ms: 0.0,
            elapsed_ms: 10.0,
            events: Some(2),
            position: None,
            state: Some(report),
            effect: Some("叠加 KeyX".into()),
        };
        let value = serde_json::to_value(receipt).unwrap();
        assert_eq!(value["state"]["keys"], serde_json::json!(["ArrowRight", "KeyX"]));
        assert_eq!(value["state"]["button"], "left");
        assert_eq!(value["effect"], "叠加 KeyX");
    }

    #[test]
    fn renewal_is_allowed_only_when_held_live_and_foreground() {
        assert!(renewal_permitted(true, true, true));
        assert!(!renewal_permitted(false, true, true));
        assert!(!renewal_permitted(true, false, true));
        assert!(!renewal_permitted(true, true, false));
    }

    #[test]
    fn cancelled_or_expired_ui_cannot_restart_a_trial() {
        let a = Trial::new();
        a.stop();
        assert!(!a.live_at(Instant::now()));
        let b = Trial::new();
        *b.last_client.lock().unwrap() = Instant::now() - LEASE;
        b.poll().unwrap();
        assert!(!b.live_at(Instant::now()));
        b.finish(Err("cancel".into()), true);
        let end = b.poll().unwrap();
        assert!(end.done && end.rows.is_empty());
        assert_eq!(end.phase, "stopped");
    }

    #[test]
    fn confirm_displays_real_target_complete_sequence_and_hold_limits() {
        let target = Destination {
            hwnd: 42,
            pid: 15,
            birth: "a".into(),
            path: r"C:\Fixture\Pad.exe".into(),
            title: "title\n\u{202e}2".into(),
        };
        let steps = vec![
            hold_right(),
            state(1200, &["ArrowRight", "KeyX"], None),
            state(500, &[], None),
        ];
        let plan = inspect_plan(&steps, 120_000, V3_LIMITS).unwrap();
        let (_head, body) = describe("000000000000F7E7", &steps, 120_000, &plan, Some(&target));
        assert!(body.contains(&target.path) && body.contains("title2"));
        assert!(body.contains("保持轨迹：ArrowRight → ArrowRight+KeyX → 全部释放"));
        assert!(body.contains("最长连续保持 1.7 秒"));
        assert!(body.contains("可随时停止并立即释放全部保持键"));
        assert!(body.contains("状态保持：ArrowRight（绝对替换）"));
        assert!(body.contains("状态：全部释放"));
        let mut long_steps = vec![hold_right()];
        for _ in 0..62 {
            long_steps.push(press(10, 30));
        }
        long_steps.push(release_all());
        let plan = inspect_plan(&long_steps, 120_000, V3_LIMITS).unwrap();
        let (_head, body) = describe(
            "000000000000F7E7",
            &long_steps,
            120_000,
            &plan,
            Some(&target),
        );
        assert!(body.contains("64. ") && body.contains("最多 64 步"));

        let mut varied = Vec::new();
        for index in 0..64u16 {
            varied.push(Step {
                wait_ms: index * 30,
                action: Action::Stroke(Gesture {
                    keys: vec!["KeyX".into()],
                    hold_ms: 30 + (index % 20),
                    ..Gesture::default()
                }),
            });
        }
        let plan = inspect_plan(&varied, 120_000, V3_LIMITS).unwrap();
        let (_head, body) = describe("000000000000F7E7", &varied, 120_000, &plan, Some(&target));
        for (index, step) in varied.iter().enumerate() {
            let Action::Stroke(g) = &step.action else {
                unreachable!()
            };
            let prefix = format!(
                "{}. {} {} ms",
                index + 1,
                if index == 0 { "等待" } else { "间隔" },
                step.wait_ms
            );
            let line = format!("{prefix}   KeyX · {} ms", g.hold_ms);
            assert!(body.contains(&line), "missing resolved line {line}");
        }
    }

    #[test]
    fn dedicated_pad_handles_all_95_keys_without_guessing_utf8_bytes() {
        for (key, _) in crate::wire::KEYS {
            let e = expected(&Gesture {
                keys: vec![key.into()],
                ..Gesture::default()
            });
            assert_eq!(e.len(), 2);
            assert!(e[0] < 0 && e[1] > 0 && e[0] == -e[1], "{key}");
        }
    }
}
