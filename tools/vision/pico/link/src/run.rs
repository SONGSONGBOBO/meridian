//! One worker owns one exclusive serial link. UI polls are a lease, not an action queue.
use super::{
    action,
    protocol::{is_empty_state, STATE_FRESH_MS},
    safety::{anchor_moved, Emergency, TargetLock},
    validate_for, wire, Action, Info, Link, Result, V2_LIMITS, V3_LIMITS,
};
use serde::Serialize;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, SyncSender},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

const CLIENT_LEASE: Duration = Duration::from_millis(600);
const STATE_FRESH: Duration = Duration::from_millis(STATE_FRESH_MS);
const SUBMIT_AGE: Duration = Duration::from_millis(80);
const TICK: Duration = Duration::from_millis(8);
const RELEASE_GUARD: Duration = Duration::from_millis(45);
const STATE_GUARD: Duration = Duration::from_millis(60);

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct State {
    pub ready: bool,
    pub message: String,
    pub device: Option<Info>,
    pub heartbeat: u16,
    pub sent: u8,
    pub stopped: bool,
}

pub struct Permit {
    pub serial: String,
    pub hwnd: usize,
    pub pid: u32,
    pub birth: String,
    pub actions: Vec<Action>,
    pub limit: u8,
}

struct Request {
    action: Action,
    aim: Option<super::Aim>,
    submitted: Instant,
    feedback: SyncSender<Result<u16>>,
}

struct Shared {
    stop: AtomicBool,
    client: Mutex<Instant>,
    state_client: Mutex<Option<Instant>>,
    state: Mutex<State>,
    busy: AtomicBool,
}

pub struct Worker {
    shared: Arc<Shared>,
    tx: SyncSender<Request>,
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.stop()
    }
}

fn state_fresh(last: Instant, now: Instant) -> bool {
    now.saturating_duration_since(last) <= STATE_FRESH
}

impl Worker {
    pub fn launch(spec: Permit, live: impl Fn() -> bool + Send + 'static) -> Result<Self> {
        Self::launch_bounded(spec, wire::RUN_MS, live)
    }

    pub fn launch_bounded(
        spec: Permit,
        duration_ms: u64,
        live: impl Fn() -> bool + Send + 'static,
    ) -> Result<Self> {
        validate_for(&spec.actions, spec.limit, duration_ms, V3_LIMITS)?;
        let (tx, rx) = mpsc::sync_channel(1);
        let now = Instant::now();
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            busy: AtomicBool::new(false),
            client: Mutex::new(now),
            state_client: Mutex::new(None),
            state: Mutex::new(State {
                ready: false,
                message: "请切到已绑定的目标窗口，10 秒内生效".into(),
                device: None,
                heartbeat: 0,
                sent: 0,
                stopped: false,
            }),
        });
        let s = shared.clone();
        thread::Builder::new()
            .name("vision-pico".into())
            .spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    execute(spec, duration_ms, &s, rx, live)
                }));
                s.stop.store(true, Ordering::Release);
                if let Ok(mut lease) = s.state_client.lock() {
                    *lease = None;
                }
                let mut state = s.state.lock().unwrap_or_else(|e| e.into_inner());
                state.ready = false;
                state.stopped = true;
                state.message = match result {
                    Ok(Ok(())) => "设备已解除授权".into(),
                    Ok(Err(e)) => e,
                    Err(_) => "设备线程异常退出".into(),
                };
            })
            .map_err(|_| "无法启动串口线程")?;
        Ok(Self { tx, shared })
    }

    /// Renews only the host-side hold freshness timestamp. The worker sends
    /// KEEP_STATE to the board separately; poll() never renews this lease.
    pub fn renew_state(&self) -> Result<()> {
        let mut lease = self
            .shared
            .state_client
            .lock()
            .map_err(|_| "保持状态时间戳异常")?;
        if self.shared.stop.load(Ordering::Acquire) {
            *lease = None;
            return Err("本轮已停止，不能续约保持状态".into());
        }
        let Some(last) = *lease else {
            return Err("当前没有已确认的保持状态，不能续约".into());
        };
        let now = Instant::now();
        if !state_fresh(last, now) {
            *lease = None;
            drop(lease);
            self.stop();
            return Err("保持状态续约已超时，已停止并释放".into());
        }
        *lease = Some(now);
        Ok(())
    }

    pub fn poll(&self) -> Result<State> {
        let mut client = self.shared.client.lock().map_err(|_| "状态异常")?;
        if client.elapsed() >= CLIENT_LEASE {
            self.stop()
        } else {
            *client = Instant::now();
        }
        let mut state = self.shared.state.lock().map_err(|_| "状态异常")?.clone();
        if self.shared.stop.load(Ordering::Acquire) && !state.stopped {
            state.stopped = true;
            state.ready = false;
            state.message = "本轮已停止或界面心跳已过期".into();
        }
        Ok(state)
    }

    pub fn stop(&self) {
        self.shared.stop.store(true, Ordering::Release);
        if let Ok(mut lease) = self.shared.state_client.lock() {
            *lease = None;
        }
    }

    pub fn stopped(&self) -> bool {
        self.shared.stop.load(Ordering::Acquire)
    }

    pub fn submit(&self, action: Action) -> Result<Receiver<Result<u16>>> {
        self.submit_at(action, None)
    }

    pub fn submit_at(
        &self,
        action: Action,
        aim: Option<super::Aim>,
    ) -> Result<Receiver<Result<u16>>> {
        action.stroke()?;
        if matches!(action, Action::State { .. }) && aim.is_some() {
            return Err("保持状态不需要定位".into());
        }
        if self.stopped()
            || !self.shared.state.lock().map_err(|_| "状态异常")?.ready
            || self.shared.busy.swap(true, Ordering::AcqRel)
        {
            self.stop();
            return Err("设备尚未就绪或已有动作，已停止".into());
        }
        let (feedback, rx) = mpsc::sync_channel(1);
        if self
            .tx
            .try_send(Request {
                action,
                aim,
                submitted: Instant::now(),
                feedback,
            })
            .is_err()
        {
            self.stop();
            return Err("设备已断开，不会重试".into());
        }
        Ok(rx)
    }
}

fn execute(
    spec: Permit,
    duration_ms: u64,
    s: &Shared,
    rx: Receiver<Request>,
    live: impl Fn() -> bool,
) -> Result<()> {
    let emergency = Emergency::register()?;
    let window = TargetLock::bind(spec.hwnd, spec.pid, &spec.birth)?;
    let open = Instant::now();
    let permitted = |held: Option<&wire::Stroke>| -> Result<()> {
        if s.stop.load(Ordering::Acquire) {
            return Err("已停止本轮授权".into());
        }
        emergency.check()?;
        if s.client.lock().map_err(|_| "状态异常")?.elapsed() >= CLIENT_LEASE || !live() {
            return Err("界面或画面失去响应，已停止".into());
        }
        if held.is_some() {
            let now = Instant::now();
            let lease = *s.state_client.lock().map_err(|_| "状态异常")?;
            match lease {
                Some(last) if state_fresh(last, now) => {}
                Some(_) => return Err("保持状态未获界面持续确认，已停止并释放".into()),
                None => return Err("保持状态缺少界面确认租约，已停止并释放".into()),
            }
        }
        Ok(())
    };
    let mut link = Link::open(&spec.serial)?;
    let info = link.hello()?;
    if !info.device.hid {
        return Err("当前为无输入诊断板".into());
    }
    if info.limits != V2_LIMITS && info.limits != V3_LIMITS {
        return Err("设备声明的能力上限不受支持".into());
    }
    validate_for(&spec.actions, spec.limit, duration_ms, info.limits)?;
    let mut focus = None;
    while open.elapsed() < Duration::from_secs(10) {
        permitted(None)?;
        if window.foreground() {
            if focus.get_or_insert_with(Instant::now).elapsed() >= Duration::from_millis(350) {
                // Let the click or Alt+Tab used to switch windows finish before arming.
                window.check(None, true, None)?;
                break;
            }
        } else if focus.is_some() {
            return Err("前台窗口已切换".into());
        }
        link.poll()?;
    }
    if open.elapsed() >= Duration::from_secs(10) {
        return Err("未在 10 秒内切换到目标窗口".into());
    }
    link.arm_for(&spec.actions, spec.limit, duration_ms, || {
        permitted(None)?;
        window.check(None, false, None)
    })?;
    let authorized = Instant::now();
    {
        permitted(None)?;
        window.check(None, false, None)?;
        let mut status = s.state.lock().map_err(|_| "状态异常")?;
        status.ready = true;
        status.message = "目标窗口已就绪".into();
        status.device = Some(info);
    }
    let run_limit = Duration::from_millis(duration_ms);
    let mut held: Option<wire::Stroke> = None;
    let mut held_cursor: Option<[i32; 2]> = None;
    let check_anchor = |anchor: Option<[i32; 2]>| -> Result<()> {
        if let Some(anchor) = anchor {
            if anchor_moved(anchor, window.cursor_point()?) {
                return Err("保持鼠标键期间指针移动，已停止并释放".into());
            }
        }
        Ok(())
    };
    loop {
        permitted(held.as_ref())?;
        window.check(None, false, held.as_ref())?;
        check_anchor(held_cursor)?;
        if authorized.elapsed() >= run_limit {
            return Err(format!("本轮已到 {duration_ms} ms 授权时长上限"));
        }
        let tick = if held_cursor.is_some() {
            Duration::from_millis(2)
        } else {
            TICK
        };
        if let Ok(req) = rx.recv_timeout(tick) {
            if req.submitted < authorized || req.submitted.elapsed() >= SUBMIT_AGE {
                return Err("动作送达过慢，已取消".into());
            }
            let is_state = matches!(req.action, Action::State { .. });
            if is_state && req.aim.is_some() {
                return Err("保持状态不需要定位".into());
            }
            let action_stroke = req.action.stroke()?;
            if !is_state {
                action::validate_against_held(held.as_ref(), &req.action)?;
            }
            let route = if is_state {
                None
            } else {
                Some(window.route(&req.action, req.aim)?)
            };
            let state_button = if is_state { action_stroke.button } else { 0 };
            let state_has_button = is_state
                && (held.as_ref().map_or(0, |stroke| stroke.button) != 0 || state_button != 0);
            let state_anchor = if state_has_button {
                if held_cursor.is_some() {
                    held_cursor
                } else {
                    Some(window.cursor_point()?)
                }
            } else {
                None
            };
            let active_anchor = state_anchor.or(held_cursor);
            // Preflight the exact command before advancing the serial sequence.
            window.check(Some(&req.action), true, held.as_ref())?;
            check_anchor(active_anchor)?;
            let mut before = true;
            let result = link.send(
                &req.action,
                || {
                    permitted(held.as_ref())?;
                    if before && req.submitted.elapsed() >= SUBMIT_AGE {
                        return Err("发送前动作过期".into());
                    }
                    window.check(Some(&req.action), before, held.as_ref())?;
                    check_anchor(active_anchor)?;
                    if let Some(route) = &route {
                        route.guard()?;
                    }
                    before = false;
                    Ok(())
                },
                |step| match &route {
                    Some(route) => route.next(step),
                    None => Err("保持状态不支持定位".into()),
                },
            );
            if result.is_ok() {
                if is_state {
                    let next = if is_empty_state(&action_stroke) {
                        None
                    } else {
                        Some(action_stroke)
                    };
                    let settle = Instant::now();
                    loop {
                        permitted(held.as_ref())?;
                        window.check(Some(&req.action), false, held.as_ref().or(next.as_ref()))?;
                        check_anchor(active_anchor)?;
                        if window.state_matches(held.as_ref(), next.as_ref())? {
                            break;
                        }
                        if settle.elapsed() > STATE_GUARD {
                            return Err("系统未确认保持状态变化，已停止".into());
                        }
                        thread::sleep(Duration::from_millis(1));
                    }
                    check_anchor(active_anchor)?;
                    held = next;
                    held_cursor = if held.as_ref().is_some_and(|stroke| stroke.button != 0) {
                        state_anchor
                    } else {
                        None
                    };
                    if held.is_some() {
                        // A fresh condition permits starting a new non-empty hold;
                        // continued holding requires explicit renew_state calls.
                        *s.state_client.lock().map_err(|_| "状态异常")? = Some(Instant::now());
                    } else {
                        *s.state_client.lock().map_err(|_| "状态异常")? = None;
                    }
                    window.check(None, false, held.as_ref())?;
                    check_anchor(held_cursor)?;
                } else {
                    let release = Instant::now();
                    while !window.released(&req.action)? {
                        permitted(held.as_ref())?;
                        window.check(Some(&req.action), false, held.as_ref())?;
                        check_anchor(held_cursor)?;
                        if release.elapsed() > RELEASE_GUARD {
                            return Err("系统未确认按键或鼠标已释放，已停止".into());
                        }
                        thread::sleep(Duration::from_millis(1));
                    }
                    check_anchor(held_cursor)?;
                }
                let mut state = s.state.lock().map_err(|_| "状态异常")?;
                state.sent = state.sent.saturating_add(1);
            }
            s.busy.store(false, Ordering::Release);
            if req.feedback.send(result.clone()).is_err() {
                return Err("接收端已退出".into());
            }
            result?;
        }
        let seq = link.service()?;
        s.state.lock().map_err(|_| "状态异常")?.heartbeat = seq;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn idle_worker() -> Worker {
        let (tx, _rx) = mpsc::sync_channel(1);
        let now = Instant::now();
        let shared = Arc::new(Shared {
            stop: AtomicBool::new(false),
            busy: AtomicBool::new(false),
            client: Mutex::new(now),
            state_client: Mutex::new(None),
            state: Mutex::new(State {
                ready: true,
                message: String::new(),
                device: None,
                heartbeat: 0,
                sent: 0,
                stopped: false,
            }),
        });
        Worker { shared, tx }
    }

    #[test]
    fn renew_state_only_updates_state_timestamp_and_poll_does_not() {
        let worker = idle_worker();
        assert!(worker.renew_state().is_err());
        assert_eq!(*worker.shared.state_client.lock().unwrap(), None);
        let before = Instant::now();
        *worker.shared.state_client.lock().unwrap() = Some(before);
        thread::sleep(Duration::from_millis(2));
        worker.poll().unwrap();
        let after_poll = *worker.shared.state_client.lock().unwrap();
        assert_eq!(after_poll, Some(before));
        thread::sleep(Duration::from_millis(2));
        worker.renew_state().unwrap();
        let after_renew = *worker.shared.state_client.lock().unwrap();
        assert!(after_renew.is_some_and(|at| at > before));
    }

    #[test]
    fn renew_state_rejects_stale_stopped_and_expired_general_leases() {
        let worker = idle_worker();
        *worker.shared.state_client.lock().unwrap() =
            Some(Instant::now() - Duration::from_millis(301));
        assert!(worker.renew_state().is_err());
        assert!(worker.stopped());
        assert_eq!(*worker.shared.state_client.lock().unwrap(), None);

        let stopped = idle_worker();
        *stopped.shared.state_client.lock().unwrap() = Some(Instant::now());
        stopped.stop();
        assert_eq!(*stopped.shared.state_client.lock().unwrap(), None);
        assert!(stopped.renew_state().is_err());

        let expired = idle_worker();
        *expired.shared.client.lock().unwrap() = Instant::now() - Duration::from_millis(601);
        *expired.shared.state_client.lock().unwrap() = Some(Instant::now());
        let state = expired.poll().unwrap();
        assert!(state.stopped && !state.ready);
        assert!(expired.stopped());
        assert_eq!(*expired.shared.state_client.lock().unwrap(), None);
        assert!(expired.renew_state().is_err());
    }

    #[test]
    fn state_freshness_expires_only_after_300ms_without_renewal() {
        let now = Instant::now();
        assert!(state_fresh(now, now));
        assert!(state_fresh(now, now + Duration::from_millis(300)));
        assert!(!state_fresh(now, now + Duration::from_millis(301)));
    }

    #[test]
    fn launch_bounded_rejects_out_of_range_duration_before_opening_usb() {
        let spec = Permit {
            serial: "0000000000000000".into(),
            hwnd: 1,
            pid: 1,
            birth: "0".into(),
            actions: vec![Action::Key {
                key: "KeyA".into(),
                hold: 60,
            }],
            limit: 1,
        };
        assert!(Worker::launch_bounded(spec, 999, || true).is_err());
    }
}
