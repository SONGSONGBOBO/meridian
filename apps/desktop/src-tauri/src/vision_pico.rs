//! Same-PC capability. Bound to the native capture object, never to a browser-supplied HWND.
use super::{local, session, Session, Source, Target};
use meridian_pico_link::{
    devices, pad,
    run::{Permit, State, Worker},
    trial, validate_for, Action, Aim, Device, Info, Limits, Link,
};
use serde::Deserialize;
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::WebviewWindow;

const MAX_AGE: Duration = Duration::from_millis(1500);
const RENEW_MAX_AGE: Duration = Duration::from_millis(250);

fn default_duration_ms() -> u64 {
    trial::DEFAULT_DURATION_MS
}

#[derive(Default)]
pub(super) struct Evidence(VecDeque<(u64, Instant, (u32, u32))>);
impl Evidence {
    fn record(&mut self, id: u64, at: Instant, dims: (u32, u32)) {
        while self.0.len() >= 64 {
            self.0.pop_front();
        }
        self.0.push_back((id, at, dims));
    }
    fn fresh(&self) -> bool {
        self.0
            .back()
            .is_some_and(|(_, t, _)| t.elapsed() <= MAX_AGE)
    }
    fn captured(&self, id: u64) -> Option<(Instant, (u32, u32))> {
        self.0
            .iter()
            .find(|&&(n, _, _)| n == id)
            .map(|&(_, at, dims)| (at, dims))
    }
    fn capture_allowing(
        &self,
        id: u64,
        after: Instant,
        aim: Option<Aim>,
        max_age: Duration,
    ) -> Option<Instant> {
        self.0
            .iter()
            .find(|&&(n, t, size)| {
                id == n
                    && t > after
                    && t.elapsed() <= max_age
                    && aim
                        .is_none_or(|v| size == (v.width, v.height) && v.x <= 32767 && v.y <= 32767)
            })
            .map(|&(_, t, _)| t)
    }
    #[cfg(test)]
    fn allows(&self, id: u64, after: Instant, aim: Option<Aim>) -> bool {
        self.capture_allowing(id, after, aim, MAX_AGE).is_some()
    }
}

fn bound(s: &Session) -> Result<&Target, String> {
    match &s.opts.source {
        Source::Window { target } if s.opts.local_pico && s.opts.video_fps == 0 => Ok(target),
        _ => Err("需要本机 Pico 专用的窗口采集".into()),
    }
}
fn live(s: &Session) -> bool {
    !s.stop.load(Ordering::Acquire)
        && s.state.lock().is_ok_and(|v| {
            v.status.phase == "recording"
                && !v.paused
                && v.evidence.fresh()
                && v.heartbeat.elapsed() < MAX_AGE
        })
}
async fn probe_link(serial: String) -> Result<Info, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut link = Link::open(&serial)?;
        link.hello()
    })
    .await
    .map_err(|_| "设备自检线程退出".to_string())?
}

#[tauri::command]
pub(crate) async fn vision_pico_devices(window: WebviewWindow) -> Result<Vec<Device>, String> {
    local(&window)?;
    tauri::async_runtime::spawn_blocking(devices)
        .await
        .map_err(|_| "设备枚举失败")?
}
// Reserve the device during confirmation too. A pending custom test, a visual
// round, and a normal capture must never be able to arm simultaneously.
static TESTING: AtomicBool = AtomicBool::new(false);
static BEGINNING: AtomicBool = AtomicBool::new(false);
static TEST: Mutex<Option<(String, Arc<trial::Trial>)>> = Mutex::new(None);
pub(super) fn testing() -> bool {
    TESTING.load(Ordering::Acquire)
}
struct TestGuard;
impl Drop for TestGuard {
    fn drop(&mut self) {
        TESTING.store(false, Ordering::Release);
    }
}
impl TestGuard {
    fn acquire() -> Result<Self, String> {
        if BEGINNING.load(Ordering::Acquire) || TESTING.swap(true, Ordering::AcqRel) {
            return Err("另一项实测或授权正在进行，请先停止".into());
        }
        let guard = TestGuard;
        if BEGINNING.load(Ordering::Acquire) {
            return Err("另一项授权正在进行，请先停止".into());
        }
        available()?;
        Ok(guard)
    }
}
struct BeginGuard;
impl Drop for BeginGuard {
    fn drop(&mut self) {
        BEGINNING.store(false, Ordering::Release);
    }
}
impl BeginGuard {
    fn acquire() -> Result<Self, String> {
        if TESTING.load(Ordering::Acquire) || BEGINNING.swap(true, Ordering::AcqRel) {
            return Err("另一项实测或授权正在进行，请先停止".into());
        }
        let guard = BeginGuard;
        if TESTING.load(Ordering::Acquire) {
            return Err("另一项实测正在进行，请先停止".into());
        }
        Ok(guard)
    }
}
fn available() -> Result<(), String> {
    if SLOT
        .lock()
        .map_err(|_| "设备异常")?
        .as_ref()
        .is_some_and(|a| !a.worker.stopped())
        || super::ACTIVE
            .lock()
            .map_err(|_| "采集状态异常")?
            .as_ref()
            .is_some_and(|s| !s.stop.load(Ordering::Acquire))
    {
        return Err("请先停止窗口采集和动作会话".into());
    }
    Ok(())
}

fn state_parts(action: &Action) -> Option<(Vec<String>, Option<String>)> {
    match action {
        Action::State { keys, button } => Some((keys.clone(), button.clone())),
        _ => None,
    }
}
fn state_text(keys: &[String], button: &Option<String>) -> String {
    let mut fields: Vec<String> = keys.to_vec();
    if let Some(button) = button {
        fields.push(format!("鼠标 {button}"));
    }
    if fields.is_empty() {
        "全部释放".into()
    } else {
        fields.join("+")
    }
}
fn hold_summary(actions: &[Action]) -> String {
    let mut items = Vec::new();
    for action in actions {
        if let Some((keys, button)) = state_parts(action) {
            let text = state_text(&keys, &button);
            if !items.contains(&text) {
                items.push(text);
            }
        }
    }
    items.join(" → ")
}
fn validate_vision_plan(
    actions: &[Action],
    limit: u8,
    duration_ms: u64,
    limits: Limits,
) -> Result<(), String> {
    if !(trial::MIN_DURATION_MS..=trial::MAX_DURATION_MS).contains(&duration_ms) {
        return Err("本轮时长应在 1–120 秒内".into());
    }
    if duration_ms > limits.max_run_ms {
        return Err(format!(
            "当前固件单轮最长 {} ms，不能按 {} ms 执行",
            limits.max_run_ms, duration_ms
        ));
    }
    if limits.state_lease_ms == 0
        && actions
            .iter()
            .any(|action| matches!(action, Action::State { .. }))
    {
        return Err("当前设备为 V2 固件，不支持保持状态（需 V3 固件）".into());
    }
    validate_for(actions, limit, duration_ms, limits)?;
    Ok(())
}

fn vision_plan_texts(
    target: &Target,
    title: &str,
    serial: &str,
    actions: &[Action],
    intervals: &[u16],
    limit: u8,
    duration_ms: u64,
    limits: Limits,
) -> (String, String) {
    let heading = format!("允许本机 Pico 执行这一轮？ · 设备尾号 {}", &serial[12..]);
    let summary = actions
        .iter()
        .enumerate()
        .map(|(index, action)| match intervals.get(index) {
            Some(ms) if *ms > 0 => format!("{} · 释放后至少等 {ms} ms", action.label()),
            _ => action.label(),
        })
        .collect::<Vec<_>>()
        .join("、");
    let holds = hold_summary(actions);
    let hold_text = if holds.is_empty() {
        "本轮没有保持状态；停止时立即释放。".to_string()
    } else {
        format!(
            "可保持：{holds}。初次按下和保持中叠加动作也仅接受 250 ms 内且晚于授权、上次操作和已用续期帧的新鲜帧；续期帧号必须严格递增。停止或异常时立即释放全部保持键，可在中途直接释放。"
        )
    };
    let body = format!(
        "{path}\nPID {pid} · {title}\n\n{summary}\n{hold_text}\n最多 {limit} 次（设备上限 {cap}），最长 {duration:.0} 秒（设备上限 {maximum:.0} 秒；可随时中途停止并释放）。\n持有中可叠加已授权的相容短按，但不能用短按或重复旧帧续约。释放与急停路径始终可用。\n\n选择“确认执行”后请在 10 秒内切回目标窗口。切走即停止并释放。全局急停 Ctrl + Alt + F10。",
        path = target.path,
        pid = target.pid,
        title = title,
        summary = summary,
        hold_text = hold_text,
        limit = limit,
        cap = limits.max_actions,
        duration = duration_ms as f64 / 1000.0,
        maximum = limits.max_run_ms as f64 / 1000.0
    );
    (heading, body)
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum TestTarget {
    Pad,
    Window { target: Target },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TrialRequest {
    serial: String,
    destination: TestTarget,
    steps: Vec<trial::Step>,
    #[serde(default = "default_duration_ms")]
    duration_ms: u64,
}

#[tauri::command]
pub(crate) async fn vision_pico_trial_start(
    window: WebviewWindow,
    request: TrialRequest,
) -> Result<String, String> {
    local(&window)?;
    let TrialRequest {
        serial,
        destination,
        steps,
        duration_ms,
    } = request;
    if serial.len() != 16 || !serial.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("设备编号无效".into());
    }
    if !(trial::MIN_DURATION_MS..=trial::MAX_DURATION_MS).contains(&duration_ms) {
        return Err("本轮时长应在 1–120 秒内".into());
    }
    let guard = TestGuard::acquire()?;
    let limits = probe_link(serial.clone()).await?.limits;
    trial::validate_for(&steps, duration_ms, limits)?;
    let owner = window.hwnd().map_err(|_| "主窗口已关闭")?.0 as usize;
    // Use the current native enumeration for both the prompt and the permit.
    // The caller cannot supply a different path or a reassuring fake title.
    let selected = match destination {
        TestTarget::Pad => None,
        TestTarget::Window { target } => Some(
            Source::Window { target }
                .select(super::vision_windows(window.clone()).await?)?
                .ok_or("请选择当前可见的进程窗口")?,
        ),
    };
    let dest = selected
        .as_ref()
        .map(|t| -> Result<trial::Destination, String> {
            Ok(trial::Destination {
                hwnd: t.hwnd.parse().map_err(|_| "无效的窗口编号")?,
                pid: t.pid,
                birth: t.birth.clone(),
                title: t.title.clone(),
                path: t.path.clone(),
            })
        })
        .transpose()?;
    let external = dest.is_some();
    let id = uuid::Uuid::new_v4().to_string();
    let control = trial::Trial::new();
    *TEST.lock().map_err(|_| "测试状态异常")? = Some((id.clone(), control.clone()));
    std::thread::Builder::new()
        .name("pico-trial".into())
        .spawn(move || {
            let _guard = guard;
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                trial::execute(
                    control.clone(),
                    serial,
                    steps,
                    trial::Bounds {
                        duration_ms,
                        limits,
                    },
                    owner,
                    dest,
                    || {
                        local(&window)?;
                        if window.hwnd().map_err(|_| "主窗口已关闭")?.0 as usize != owner {
                            return Err("主窗口已更换".into());
                        }
                        available()?;
                        if let Some(t) = &selected {
                            let win = t.checked().ok_or("进程或目标窗口已更换，未发送动作")?;
                            if win.title().ok().as_ref() != Some(&t.title) {
                                return Err("确认期间目标标题改变，请刷新后再试".into());
                            }
                        }
                        Ok(())
                    },
                )
            }))
            .unwrap_or_else(|_| Err("实测线程异常，已停止".into()));
            control.finish(result, external);
        })
        .map_err(|_| "无法创建实测线程")?;
    Ok(id)
}

#[tauri::command]
pub(crate) fn vision_pico_trial_status(
    window: WebviewWindow,
    id: String,
    cancel: bool,
) -> Result<trial::Status, String> {
    local(&window)?;
    let session = TEST
        .lock()
        .map_err(|_| "测试状态异常")?
        .as_ref()
        .filter(|(key, _)| *key == id)
        .map(|(_, test)| test.clone())
        .ok_or("本轮测试已失效")?;
    if cancel || !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(true) {
        session.stop();
    }
    session.poll()
}

#[tauri::command]
pub(crate) async fn vision_pico_test(
    window: WebviewWindow,
    serial: String,
    drill: pad::Drill,
) -> Result<Vec<pad::ResultRow>, String> {
    local(&window)?;
    if serial.len() != 16 || !serial.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("设备编号无效".into());
    }
    let _test_guard = TestGuard::acquire()?;
    let owner = window.hwnd().map_err(|_| "无法获取主窗口")?.0 as usize;
    // The native confirmation lives in the actual test window. Keep Windows
    // focus on that same HWND between the click and the first USB report.
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::spawn(move || {
            pad::run_desktop(serial, drill, owner, || {
                local(&window)?;
                if window.hwnd().map_err(|_| "主窗口已关闭")?.0 as usize != owner {
                    return Err("测试期间主窗口已更换".into());
                }
                available()
            })
        })
        .join()
        .map_err(|_| "测试线程异常".to_string())?
    })
    .await
    .map_err(|_| "无法启动测试")?
}

#[tauri::command]
pub(crate) async fn vision_pico_probe(
    window: WebviewWindow,
    serial: String,
) -> Result<Info, String> {
    local(&window)?;
    if testing()
        || BEGINNING.load(Ordering::Acquire)
        || SLOT
            .lock()
            .map_err(|_| "设备状态不可用")?
            .as_ref()
            .is_some_and(|a| !a.worker.stopped())
    {
        return Err("请先停止当前实测或授权，再自检设备".into());
    }
    probe_link(serial).await
}

#[tauri::command]
pub(crate) async fn vision_pico_frame(
    window: WebviewWindow,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    let s = session(&window, &id)?;
    bound(&s)?;
    if window.is_minimized().unwrap_or(true) || !window.is_visible().unwrap_or(false) {
        s.stop.store(true, Ordering::Release);
    }
    let frame = next_frame(&s).await?;
    Ok(tauri::ipc::Response::new(frame))
}

pub(super) async fn next_frame(s: &Session) -> Result<Vec<u8>, String> {
    {
        let mut v = s.state.lock().map_err(|_| "采集状态不可用")?;
        if s.stop.load(Ordering::Acquire) || v.status.phase == "ended" || v.paused {
            return Err(v
                .status
                .error
                .clone()
                .unwrap_or_else(|| "授权窗口已停止".into()));
        }
        if v.status.phase == "opening" {
            v.status.phase = "waiting";
        }
        v.heartbeat = Instant::now();
        v.latest = None;
        v.requested = true;
    }
    // A stale notification can follow a timeout. Always check the actual slot.
    let until = tokio::time::Instant::now() + Duration::from_millis(180);
    loop {
        if tokio::time::timeout_at(until, s.frame_ready.notified())
            .await
            .is_err()
        {
            break;
        }
        if s.state
            .lock()
            .map_err(|_| "采集状态不可用")?
            .latest
            .is_some()
        {
            break;
        }
    }
    let mut v = s.state.lock().map_err(|_| "采集状态不可用")?;
    v.requested = false;
    if s.stop.load(Ordering::Acquire) || v.status.phase == "ended" {
        return Err(v
            .status
            .error
            .clone()
            .unwrap_or_else(|| "授权窗口已停止".into()));
    }
    if v.paused {
        return Err("采集已暂停".into());
    }
    // Only the chosen native window can produce a receipt. Always transfer the matching JPEG.
    let Some((at, bytes)) = v.latest.take().filter(|(at, _)| at.elapsed() < MAX_AGE) else {
        return Ok(Vec::new());
    };
    let frame = v.status.previews;
    let dims = v.frame_size;
    v.evidence.record(frame, at, dims);
    drop(v);
    let mut out = Vec::with_capacity(12 + bytes.len());
    out.extend(frame.to_le_bytes());
    out.extend((at.elapsed().as_millis() as u32).to_le_bytes());
    out.extend(bytes);
    Ok(out)
}

struct Active {
    id: String,
    capture: Arc<Session>,
    worker: Worker,
    gate: Mutex<Gate>,
    // Slot order and the required wait were confirmed together with each action.
    intervals: Vec<(Action, u16)>,
    hold: Mutex<VisualHold>,
}

fn release_gap(
    intervals: &[(Action, u16)],
    slot: Option<usize>,
    action: &Action,
) -> Result<Duration, String> {
    if intervals.is_empty() && slot.is_none() {
        return Ok(Duration::ZERO);
    }
    slot.and_then(|n| intervals.get(n))
        .filter(|(granted, _)| granted == action)
        .map(|(_, ms)| Duration::from_millis(u64::from(*ms)))
        .ok_or_else(|| "动作与已确认的间隔不匹配".into())
}

#[derive(Default)]
enum Gate {
    #[default]
    Waiting,
    Ready(Instant),
    Sending,
}

impl Gate {
    fn ready(&mut self) {
        if matches!(self, Self::Waiting) {
            *self = Self::Ready(Instant::now());
        }
    }
    fn take(&mut self) -> Option<Instant> {
        if let Self::Ready(since) = *self {
            *self = Self::Sending;
            Some(since)
        } else {
            None
        }
    }
}

#[derive(Clone, Debug)]
struct HeldVisual {
    since: Instant,
    renewals: u32,
}

#[derive(Default)]
struct VisualHold {
    held: Option<HeldVisual>,
    last_operation: Option<Instant>,
    last_condition_frame: Option<u64>,
    last_condition_capture: Option<Instant>,
}

impl VisualHold {
    fn is_holding(&self) -> bool {
        self.held.is_some()
    }

    fn used_condition(&mut self, frame: u64, captured: Instant) {
        self.last_condition_frame = Some(frame);
        self.last_condition_capture = Some(captured);
    }

    fn check_condition(
        &self,
        frame: u64,
        captured: Instant,
        now: Instant,
        gate_after: Instant,
    ) -> Result<(), &'static str> {
        if now.saturating_duration_since(captured) > RENEW_MAX_AGE {
            return Err("条件动作的帧超过 250 ms");
        }
        if captured <= gate_after {
            return Err("条件动作的帧早于授权或上次操作");
        }
        if self
            .last_operation
            .is_some_and(|operation| captured <= operation)
        {
            return Err("条件动作的帧早于上次操作");
        }
        if self
            .held
            .as_ref()
            .is_some_and(|held| captured <= held.since)
        {
            return Err("条件动作的帧早于保持确认");
        }
        if self
            .last_condition_frame
            .is_some_and(|last| frame <= last)
        {
            return Err("条件帧号必须严格递增");
        }
        if self
            .last_condition_capture
            .is_some_and(|last| captured <= last)
        {
            return Err("条件动作的帧早于已用续期帧");
        }
        Ok(())
    }

    fn apply_state(&mut self, nonempty: bool, ack_at: Instant) {
        self.last_operation = Some(ack_at);
        if nonempty {
            self.held = Some(HeldVisual {
                since: ack_at,
                renewals: 0,
            });
        } else {
            self.held = None;
        }
    }

    fn finish_operation(&mut self, ack_at: Instant) {
        self.last_operation = Some(ack_at);
    }

    fn clear(&mut self) {
        self.held = None;
        self.last_operation = None;
        self.last_condition_frame = None;
        self.last_condition_capture = None;
    }

    fn check_renew(
        &self,
        frame: u64,
        captured: Instant,
        now: Instant,
        ui_visible: bool,
        target_visible: bool,
        capture_live: bool,
        worker_live: bool,
    ) -> Result<(), &'static str> {
        let Some(held) = &self.held else {
            return Err("当前没有已保持的视觉状态");
        };
        if !ui_visible {
            return Err("主界面不可见或已最小化");
        }
        if !target_visible {
            return Err("目标窗口不可见或已改变");
        }
        if !capture_live {
            return Err("采集会话已停止或画面过期");
        }
        if !worker_live {
            return Err("设备会话已停止");
        }
        if now.saturating_duration_since(captured) > RENEW_MAX_AGE {
            return Err("续约帧超过 250 ms");
        }
        if captured <= held.since {
            return Err("续约帧早于保持确认");
        }
        if self
            .last_operation
            .is_some_and(|operation| captured <= operation)
        {
            return Err("续约帧早于最近操作确认");
        }
        if self
            .last_condition_frame
            .is_some_and(|last| frame <= last)
        {
            return Err("续约帧号必须严格递增");
        }
        if self
            .last_condition_capture
            .is_some_and(|last| captured <= last)
        {
            return Err("续约帧早于已用续期帧");
        }
        Ok(())
    }

    fn accept(&mut self, frame: u64, captured: Instant) -> Result<(), &'static str> {
        if self.held.is_none() {
            return Err("当前没有已保持的视觉状态");
        }
        self.used_condition(frame, captured);
        if let Some(held) = &mut self.held {
            held.renewals = held.renewals.saturating_add(1);
        }
        Ok(())
    }
}

fn stop_hold(a: &Active) {
    a.worker.stop();
    if let Ok(mut hold) = a.hold.lock() {
        hold.clear();
    }
}
fn deny<T>(a: &Active, message: impl Into<String>) -> Result<T, String> {
    stop_hold(a);
    Err(message.into())
}

static SLOT: Mutex<Option<Arc<Active>>> = Mutex::new(None);
pub(super) fn shutdown() {
    if let Ok(mut test) = TEST.lock() {
        if let Some((_, session)) = test.take() {
            session.stop();
        }
    }
    if let Ok(mut slot) = SLOT.lock() {
        if let Some(a) = slot.take() {
            stop_hold(&a)
        }
    }
}
fn active(window: &WebviewWindow, id: &str) -> Result<Arc<Active>, String> {
    local(window)?;
    let a = SLOT
        .lock()
        .map_err(|_| "设备状态不可用")?
        .as_ref()
        .filter(|a| a.id == id)
        .cloned()
        .ok_or("授权已失效")?;
    if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(true) {
        stop_hold(&a);
        return Err("主窗口已隐藏".into());
    }
    Ok(a)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Request {
    capture_id: String,
    serial: String,
    actions: Vec<Action>,
    #[serde(default)]
    intervals: Vec<u16>,
    limit: u8,
    #[serde(default = "default_duration_ms")]
    duration_ms: u64,
}

#[tauri::command]
pub(crate) async fn vision_pico_begin(
    window: WebviewWindow,
    request: Request,
) -> Result<String, String> {
    let s = session(&window, &request.capture_id)?;
    let target = bound(&s)?;
    if request.serial.len() != 16
        || !request.serial.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("设备编号无效".into());
    }
    if !(trial::MIN_DURATION_MS..=trial::MAX_DURATION_MS).contains(&request.duration_ms) {
        return Err("本轮时长应在 1–120 秒内".into());
    }
    if (!request.intervals.is_empty() && request.actions.len() != request.intervals.len())
        || request.intervals.iter().any(|ms| *ms > 10_000)
    {
        return Err("授权清单与按键间隔不匹配或间隔超过 10000 ms".into());
    }
    if testing() {
        return Err("请先结束键鼠实测再授权".into());
    }
    let _begin = BeginGuard::acquire()?;
    if SLOT
        .lock()
        .map_err(|_| "设备状态不可用")?
        .as_ref()
        .is_some_and(|a| !a.worker.stopped())
    {
        return Err("另一轮授权仍在运行".into());
    }
    if !live(&s) {
        return Err("目标窗口失效或没有新鲜画面".into());
    }
    let limits = probe_link(request.serial.clone()).await?.limits;
    validate_vision_plan(
        &request.actions,
        request.limit,
        request.duration_ms,
        limits,
    )?;
    if !live(&s) || target.checked().is_none() {
        return Err("确认前目标窗口或采集会话已改变".into());
    }
    let intervals = request
        .actions
        .iter()
        .cloned()
        .zip(request.intervals.iter().copied())
        .collect();
    let title = target
        .checked()
        .and_then(|win| win.title().ok())
        .ok_or("无法核对目标标题")?
        .chars()
        .filter(|ch| !ch.is_control())
        .take(96)
        .collect::<String>();
    let (heading, body) = vision_plan_texts(
        target,
        &title,
        &request.serial,
        &request.actions,
        &request.intervals,
        request.limit,
        request.duration_ms,
        limits,
    );
    let owner = window.hwnd().map_err(|_| "主窗口已关闭")?.0 as usize;
    let dialog_window = window.clone();
    let dialog_session = s.clone();
    let confirmed = tauri::async_runtime::spawn_blocking(move || {
        pad::confirm_plan(owner, &heading, &body, || {
            if !dialog_window.is_visible().unwrap_or(false)
                || dialog_window.is_minimized().unwrap_or(true)
            {
                return Err("主窗口不可见".into());
            }
            if !live(&dialog_session) {
                return Err("采集会话已停止".into());
            }
            Ok(())
        })
    })
    .await
    .map_err(|_| "确认窗口异常")?;
    confirmed.map_err(|error| {
        if error == "已取消实测" {
            "已取消本轮授权".into()
        } else {
            error
        }
    })?;
    local(&window)?;
    if !Arc::ptr_eq(&session(&window, &request.capture_id)?, &s)
        || !live(&s)
        || target.checked().is_none()
    {
        return Err("确认期间目标或采集会话已改变".into());
    }
    let spec = Permit {
        serial: request.serial,
        hwnd: target.hwnd.parse().map_err(|_| "窗口编号无效")?,
        pid: target.pid,
        birth: target.birth.clone(),
        actions: request.actions,
        limit: request.limit,
    };
    let mut slot = SLOT.lock().map_err(|_| "设备状态不可用")?;
    if slot.as_ref().is_some_and(|a| !a.worker.stopped()) {
        return Err("另一轮授权仍在运行".into());
    }
    let captured = s.clone();
    let worker = Worker::launch_bounded(spec, request.duration_ms, move || live(&captured))?;
    let id = uuid::Uuid::new_v4().to_string();
    *slot = Some(Arc::new(Active {
        id: id.clone(),
        capture: s,
        worker,
        gate: Mutex::new(Gate::Waiting),
        intervals,
        hold: Mutex::new(VisualHold::default()),
    }));
    Ok(id)
}

#[tauri::command]
pub(crate) fn vision_pico_poll(window: WebviewWindow, id: String) -> Result<State, String> {
    let a = active(&window, &id)?;
    let state = a.worker.poll()?;
    if state.ready {
        a.gate.lock().map_err(|_| "授权状态不可用")?.ready();
    }
    if state.stopped {
        if let Ok(mut hold) = a.hold.lock() {
            hold.clear();
        }
    }
    Ok(state)
}

#[tauri::command]
pub(crate) async fn vision_pico_send(
    window: WebviewWindow,
    id: String,
    frame: u64,
    action: Action,
    aim: Option<Aim>,
    timing_slot: Option<usize>,
) -> Result<u16, String> {
    let a = active(&window, &id)?;
    let gap = match release_gap(&a.intervals, timing_slot, &action) {
        Ok(gap) => gap,
        Err(error) => return deny(&a, error),
    };
    let state = state_parts(&action);
    let is_release = state
        .as_ref()
        .is_some_and(|(keys, button)| keys.is_empty() && button.is_none());
    let hold_active = match a.hold.lock() {
        Ok(hold) => hold.is_holding(),
        Err(_) => return deny(&a, "保持状态不可用"),
    };
    let requires_condition = !is_release && (state.is_some() || hold_active);
    let gate_after = {
        let mut gate = a.gate.lock().map_err(|_| "授权状态不可用")?;
        gate.take()
    };
    let Some(gate_after) = gate_after else {
        return deny(&a, "画面缺失、过期或已使用");
    };
    let captured = {
        let state_lock = match a.capture.state.lock() {
            Ok(state) => state,
            Err(_) => return deny(&a, "采集状态不可用"),
        };
        state_lock.evidence.capture_allowing(
            frame,
            gate_after,
            aim,
            if requires_condition {
                RENEW_MAX_AGE
            } else {
                MAX_AGE
            },
        )
    };
    let Some(captured) = captured else {
        return deny(&a, "画面缺失、过期或已使用");
    };
    if !live(&a.capture) {
        return deny(&a, "画面缺失、过期或已使用");
    }
    if requires_condition {
        let mut hold = match a.hold.lock() {
            Ok(hold) => hold,
            Err(_) => return deny(&a, "保持状态不可用"),
        };
        if let Err(message) =
            hold.check_condition(frame, captured, Instant::now(), gate_after)
        {
            drop(hold);
            return deny(&a, message);
        }
        // Record the frame before submitting so the frame that authorizes a
        // hold or overlay can never also renew it, even while it is in flight.
        hold.used_condition(frame, captured);
    }
    let stroke = match action.stroke() {
        Ok(stroke) => stroke,
        Err(error) => return deny(&a, error),
    };
    let budget = (if state.is_some() {
        0
    } else {
        stroke.budget()
    }) + 700;
    let rx = match a.worker.submit_at(action.clone(), aim) {
        Ok(rx) => rx,
        Err(error) => return deny(&a, error),
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(Duration::from_millis(budget))
    })
    .await
    .map_err(|_| "设备等待异常")?
    .map_err(|_| "未收到设备回执");
    if !matches!(&result, Ok(Ok(_))) {
        stop_hold(&a);
    }
    let seq = result??;
    let ack_at = Instant::now();
    if let Some((keys, button)) = state {
        let nonempty = !keys.is_empty() || button.is_some();
        let mut hold = a.hold.lock().map_err(|_| "保持状态不可用")?;
        hold.apply_state(nonempty, ack_at);
    } else {
        let mut hold = a.hold.lock().map_err(|_| "保持状态不可用")?;
        hold.finish_operation(ack_at);
    }
    *a.gate.lock().map_err(|_| "授权状态不可用")? = Gate::Ready(Instant::now() + gap);
    Ok(seq)
}

#[tauri::command]
pub(crate) fn vision_pico_renew(
    window: WebviewWindow,
    id: String,
    frame: u64,
) -> Result<(), String> {
    let a = active(&window, &id)?;
    let same_session = session(&window, &a.capture.id)
        .ok()
        .is_some_and(|current| Arc::ptr_eq(&current, &a.capture));
    if !same_session {
        return deny(&a, "采集会话已更换");
    }
    let target_visible = match bound(&a.capture) {
        Ok(target) => target.checked().is_some(),
        Err(error) => return deny(&a, error),
    };
    let captured = a
        .capture
        .state
        .lock()
        .ok()
        .and_then(|state| state.evidence.captured(frame).map(|(at, _)| at));
    let Some(captured) = captured else {
        return deny(&a, "续约帧尚未作为已采集画面登记");
    };
    let ui_visible = local(&window).is_ok()
        && window.is_visible().unwrap_or(false)
        && !window.is_minimized().unwrap_or(true);
    let mut hold = match a.hold.lock() {
        Ok(hold) => hold,
        Err(_) => {
            stop_hold(&a);
            return Err("保持状态不可用".into());
        }
    };
    if let Err(message) = hold.check_renew(
        frame,
        captured,
        Instant::now(),
        ui_visible,
        target_visible,
        live(&a.capture),
        !a.worker.stopped(),
    ) {
        drop(hold);
        stop_hold(&a);
        return Err(message.into());
    }
    if let Err(error) = a.worker.renew_state() {
        drop(hold);
        stop_hold(&a);
        return Err(error);
    }
    let _ = hold.accept(frame, captured);
    Ok(())
}

#[tauri::command]
pub(crate) fn vision_pico_stop(window: WebviewWindow, id: String) -> Result<(), String> {
    local(&window)?;
    let mut slot = SLOT.lock().map_err(|_| "设备状态不可用")?;
    if slot.as_ref().is_some_and(|a| a.id == id) {
        if let Some(a) = slot.take() {
            stop_hold(&a);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use meridian_pico_link::{Gesture, V2_LIMITS, V3_LIMITS};

    fn state_action(keys: &[&str], button: Option<&str>) -> Action {
        Action::State {
            keys: keys.iter().map(|key| (*key).into()).collect(),
            button: button.map(Into::into),
        }
    }

    #[test]
    fn slot_and_interval_are_bound_to_the_approved_action() {
        let x = Action::Key {
            key: "KeyX".into(),
            hold: 90,
        };
        let y = Action::Key {
            key: "KeyY".into(),
            hold: 90,
        };
        let slots = vec![(x.clone(), 250), (y.clone(), 150)];
        assert_eq!(release_gap(&[], None, &x), Ok(Duration::ZERO));
        assert_eq!(
            release_gap(&slots, Some(0), &x),
            Ok(Duration::from_millis(250))
        );
        for n in [None, Some(1), Some(2)] {
            assert!(release_gap(&slots, n, &x).is_err());
        }
        assert!(release_gap(&[], Some(0), &x).is_err());
    }
    #[test]
    fn polling_cannot_authorize_a_second_inflight_action() {
        let mut gate = Gate::default();
        assert!(gate.take().is_none());
        gate.ready();
        assert!(gate.take().is_some());
        gate.ready();
        assert!(gate.take().is_none());
    }
    #[test]
    fn only_actual_frames_after_authorization_are_eligible() {
        let mut e = Evidence::default();
        let now = Instant::now();
        e.record(1, now - MAX_AGE - Duration::from_millis(2), (640, 480));
        assert!(!e.fresh());
        assert!(!e.allows(1, now - Duration::from_secs(4), None));
        e.record(2, now, (640, 480));
        assert_eq!(e.captured(2).map(|(_, dims)| dims), Some((640, 480)));
        assert!(e.captured(3).is_none());
        let aim = Aim {
            x: 16384,
            y: 16384,
            width: 640,
            height: 480,
        };
        assert!(e.allows(2, now - Duration::from_secs(1), Some(aim)));
        assert!(!e.allows(
            2,
            now - Duration::from_secs(1),
            Some(Aim { width: 800, ..aim })
        ));
        assert!(!e.allows(2, now, None));
        assert!(!e.allows(3, now - Duration::from_secs(1), None));
        assert!(e.allows(2, now - Duration::from_secs(1), None));
        for id in 3..=66 {
            e.record(id, now, (640, 480))
        }
        assert!(!e.allows(2, now - Duration::from_secs(1), None));
    }

    #[test]
    fn renewal_conditions_and_frame_freshness_reject_bad_cases() {
        let base = Instant::now();
        let mut hold = VisualHold::default();
        assert!(hold
            .check_renew(1, base, base, true, true, true, true)
            .is_err());
        hold.apply_state(true, base);
        assert!(hold
            .check_renew(1, base - Duration::from_millis(1), base, true, true, true, true)
            .is_err());
        assert!(hold
            .check_renew(1, base, base, true, true, true, true)
            .is_err());
        let first = base + Duration::from_millis(10);
        assert!(hold
            .check_renew(10, first, first + Duration::from_millis(5), true, true, true, true)
            .is_ok());
        for flags in [
            (false, true, true, true),
            (true, false, true, true),
            (true, true, false, true),
            (true, true, true, false),
        ] {
            assert!(hold
                .check_renew(10, first, first + Duration::from_millis(5), flags.0, flags.1, flags.2, flags.3)
                .is_err());
        }
        hold.accept(10, first).unwrap();
        assert!(hold
            .check_renew(10, first + Duration::from_millis(1), first + Duration::from_millis(5), true, true, true, true)
            .is_err());
        assert!(hold
            .check_renew(9, first + Duration::from_millis(1), first + Duration::from_millis(5), true, true, true, true)
            .is_err());
        assert!(hold
            .check_renew(11, first, first + Duration::from_millis(5), true, true, true, true)
            .is_err());
        let second = first + Duration::from_millis(10);
        assert!(hold
            .check_renew(11, second, second + Duration::from_millis(200), true, true, true, true)
            .is_ok());
        hold.accept(11, second).unwrap();
        let stale = second + Duration::from_millis(20);
        assert!(hold
            .check_renew(12, stale, stale + Duration::from_millis(251), true, true, true, true)
            .is_err());
        assert!(hold
            .check_renew(12, stale, stale + Duration::from_millis(250), true, true, true, true)
            .is_ok());
    }

    #[test]
    fn first_hold_and_overlay_require_fresh_increasing_condition_frames() {
        let base = Instant::now();
        let now = base + Duration::from_secs(2);
        let mut hold = VisualHold::default();
        assert!(hold
            .check_condition(1, now - Duration::from_millis(251), now, base)
            .is_err());
        let fresh = now - Duration::from_millis(250);
        assert!(hold
            .check_condition(1, fresh, now, base)
            .is_ok());
        hold.used_condition(1, fresh);
        assert!(hold
            .check_condition(2, fresh, fresh + Duration::from_millis(1), base)
            .is_err());
        assert!(hold
            .check_condition(1, fresh + Duration::from_millis(1), fresh + Duration::from_millis(2), base)
            .is_err());
        hold.apply_state(true, fresh + Duration::from_millis(5));
        let overlay_frame = fresh + Duration::from_millis(10);
        let overlay_now = overlay_frame + Duration::from_millis(5);
        assert!(hold
            .check_condition(2, overlay_frame, overlay_now, fresh + Duration::from_millis(5))
            .is_ok());
        hold.used_condition(2, overlay_frame);
        assert!(hold
            .check_condition(2, overlay_frame + Duration::from_millis(1), overlay_now + Duration::from_millis(1), fresh + Duration::from_millis(5))
            .is_err());
        assert!(hold
            .check_condition(3, overlay_frame, overlay_now + Duration::from_millis(1), fresh + Duration::from_millis(5))
            .is_err());
    }

    #[test]
    fn overlay_ack_and_release_invalidate_old_frames_and_clear_hold() {
        let base = Instant::now();
        let mut hold = VisualHold::default();
        let state_ack = base + Duration::from_millis(5);
        hold.apply_state(true, state_ack);
        hold.used_condition(10, base);
        let overlay_frame = state_ack + Duration::from_millis(10);
        let overlay_now = overlay_frame + Duration::from_millis(5);
        assert!(hold
            .check_condition(11, overlay_frame, overlay_now, state_ack)
            .is_ok());
        hold.used_condition(11, overlay_frame);
        assert!(hold
            .check_renew(11, overlay_frame, overlay_now, true, true, true, true)
            .is_err());
        let overlay_ack = overlay_now + Duration::from_millis(20);
        hold.finish_operation(overlay_ack);
        let during = overlay_frame + Duration::from_millis(1);
        assert!(hold
            .check_renew(12, during, overlay_ack + Duration::from_millis(5), true, true, true, true)
            .is_err());
        let after = overlay_ack + Duration::from_millis(5);
        assert!(hold
            .check_renew(12, after, after + Duration::from_millis(5), true, true, true, true)
            .is_ok());
        hold.accept(12, after).unwrap();
        assert!(hold
            .check_renew(11, after + Duration::from_millis(1), after + Duration::from_millis(2), true, true, true, true)
            .is_err());
        assert!(hold
            .check_renew(12, after + Duration::from_millis(1), after + Duration::from_millis(2), true, true, true, true)
            .is_err());
        let release_ack = after + Duration::from_millis(20);
        hold.apply_state(false, release_ack);
        assert!(hold
            .check_renew(13, release_ack + Duration::from_millis(1), release_ack + Duration::from_millis(2), true, true, true, true)
            .is_err());
    }

    #[test]
    fn vision_plan_uses_actual_v2_and_v3_limits() {
        let key = Action::Key {
            key: "KeyA".into(),
            hold: 60,
        };
        let stroke = Action::Stroke(Gesture {
            keys: vec!["KeyX".into()],
            hold_ms: 60,
            ..Gesture::default()
        });
        let held = state_action(&["ArrowRight"], None);
        let held_with_x = state_action(&["ArrowRight", "KeyX"], None);
        let release = state_action(&[], None);
        assert!(validate_vision_plan(&[key.clone(), stroke.clone()], 5, 30_000, V2_LIMITS).is_ok());
        assert!(validate_vision_plan(&[held.clone()], 1, 30_000, V2_LIMITS).is_err());
        assert!(validate_vision_plan(&[key.clone()], 6, 30_000, V2_LIMITS).is_err());
        assert!(validate_vision_plan(&[key.clone()], 1, 30_001, V2_LIMITS).is_err());
        assert!(validate_vision_plan(&[key.clone()], 1, 30_000, V3_LIMITS).is_ok());
        assert!(validate_vision_plan(&[key.clone()], 1, 120_000, V3_LIMITS).is_ok());
        assert!(validate_vision_plan(&[key.clone()], 1, 120_001, V3_LIMITS).is_err());
        assert!(validate_vision_plan(&[key.clone()], 1, 999, V3_LIMITS).is_err());
        assert!(validate_vision_plan(&[key], 65, 120_000, V3_LIMITS).is_err());
        assert!(validate_vision_plan(
            &[held.clone(), stroke.clone(), release.clone()],
            3,
            60_000,
            V3_LIMITS
        )
        .is_ok());
        assert!(validate_vision_plan(&[held_with_x], 1, 120_000, V3_LIMITS).is_ok());
    }

    #[test]
    fn hold_summary_names_state_keys_and_release() {
        let actions = vec![
            state_action(&["ArrowRight"], None),
            state_action(&["ArrowRight", "KeyX"], None),
            state_action(&[], None),
        ];
        assert_eq!(
            hold_summary(&actions),
            "ArrowRight → ArrowRight+KeyX → 全部释放"
        );
        assert_eq!(hold_summary(&[Action::Key { key: "KeyA".into(), hold: 60 }]), "");
    }

    #[test]
    fn vision_plan_texts_keep_all_64_resolved_entries() {
        let target = Target {
            hwnd: "42".into(),
            pid: 15,
            birth: "a".into(),
            path: r"C:\Fixture\App.exe".into(),
            title: "Fixture".into(),
        };
        let mut actions = Vec::new();
        let mut intervals = Vec::new();
        for index in 0..64u16 {
            actions.push(Action::Stroke(Gesture {
                keys: vec!["KeyX".into()],
                hold_ms: 30 + (index % 20),
                ..Gesture::default()
            }));
            intervals.push((index + 1) * 100);
        }
        validate_vision_plan(&actions, 64, 120_000, V3_LIMITS).unwrap();
        let (heading, body) = vision_plan_texts(
            &target,
            "Fixture",
            "000000000000F7E7",
            &actions,
            &intervals,
            64,
            120_000,
            V3_LIMITS,
        );
        assert!(heading.contains("F7E7"));
        for (index, action) in actions.iter().enumerate() {
            let expected = format!(
                "{} · 释放后至少等 {} ms",
                action.label(),
                intervals[index]
            );
            assert!(body.contains(&expected), "missing resolved entry {expected}");
        }
        assert!(body.contains("最多 64 次"));
        assert!(body.contains("最长 120 秒"));
        assert!(body.contains("可随时中途停止并释放"));

        let holds = vec![state_action(&["ArrowRight"], None), state_action(&[], None)];
        let (_heading, body) = vision_plan_texts(
            &target,
            "Fixture",
            "000000000000F7E7",
            &holds,
            &[],
            2,
            30_000,
            V3_LIMITS,
        );
        assert!(body.contains("可保持：ArrowRight → 全部释放"));
        assert!(body.contains("250 ms"));
        assert!(body.contains("最多 2 次"));
        assert!(body.contains("最长 30 秒"));
    }
}
