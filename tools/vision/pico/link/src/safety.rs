//! Local foreground and emergency-stop checks for Windows.

use super::{wire, Action, Aim, Pointer, Result};
use std::{cell::Cell, time::Duration};
use std::{marker::PhantomData, ptr::null_mut, rc::Rc};
use windows_sys::Win32::{
    Foundation::{CloseHandle, FILETIME, HANDLE, HWND, POINT, RECT},
    Graphics::{
        Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS},
        Gdi::ClientToScreen,
    },
    System::Threading::{
        GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    },
    UI::HiDpi::{SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2},
    UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};
fn key_down(key: u16) -> bool {
    unsafe { GetAsyncKeyState(i32::from(key)) < 0 }
}
fn usage_slice(stroke: &wire::Stroke) -> &[u8] {
    let count = stroke
        .usages
        .iter()
        .take_while(|&&usage| usage != 0)
        .count();
    &stroke.usages[..count]
}
fn needs_cursor_guard(
    held_button: u8,
    action_button: u8,
    is_state_action: bool,
    action_pointer: bool,
) -> bool {
    held_button != 0 || action_button != 0 || (!is_state_action && action_pointer)
}
pub(crate) fn anchor_moved(anchor: [i32; 2], current: [i32; 2]) -> bool {
    anchor != current
}
fn mouse_down_mask() -> u8 {
    [VK_LBUTTON, VK_RBUTTON, VK_MBUTTON, VK_XBUTTON1, VK_XBUTTON2]
        .into_iter()
        .enumerate()
        .fold(0, |mask, (index, key)| {
            mask | if key_down(key) { 1 << index } else { 0 }
        })
}
fn owned_key(usage: u8, held_keys: &[u8], action_keys: &[u8], before: bool) -> bool {
    held_keys.contains(&usage) || (!before && action_keys.contains(&usage))
}
fn owned_button(mask: u8, held_button: u8, action_button: u8, before: bool) -> bool {
    held_button & mask != 0 || (!before && action_button & mask != 0)
}
const STOP_ID: i32 = 0x524d;

/// Thread-bound. Failure to register the global stop key prevents activation.
pub struct Emergency(PhantomData<Rc<()>>);
impl Emergency {
    pub fn register() -> Result<Self> {
        if unsafe {
            RegisterHotKey(
                null_mut(),
                STOP_ID,
                MOD_CONTROL | MOD_ALT | MOD_NOREPEAT,
                u32::from(VK_F10),
            )
        } == 0
        {
            return Err("无法注册 Ctrl + Alt + F10 急停，已禁止启动".into());
        }
        Ok(Self(PhantomData))
    }
    pub fn check(&self) -> Result<()> {
        let mut msg = MSG::default();
        // No application windows belong to this dedicated worker thread.
        if unsafe { PeekMessageW(&mut msg, null_mut(), WM_HOTKEY, WM_HOTKEY, PM_REMOVE) } != 0
            || key_down(VK_ESCAPE)
        {
            return Err("已触发全局急停".into());
        }
        Ok(())
    }
}
impl Drop for Emergency {
    fn drop(&mut self) {
        unsafe {
            UnregisterHotKey(null_mut(), STOP_ID);
        }
    }
}

#[derive(Debug)]
pub struct TargetLock {
    hwnd: HWND,
    pid: u32,
    thread: u32,
    process: HANDLE,
}
impl Drop for TargetLock {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.process);
        }
    }
}
impl TargetLock {
    /// Pin the original process with a handle (HWND and PID alone may be reused).
    pub fn bind(hwnd: usize, pid: u32, birth: &str) -> Result<Self> {
        if hwnd == 0 || pid == 0 {
            return Err("缺少目标窗口".into());
        }
        // This guard lives only on the dedicated device thread.
        if unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) }
            .is_null()
        {
            return Err("无法核实目标窗口的物理坐标".into());
        }
        let window = hwnd as HWND;
        unsafe {
            let mut current = 0;
            let thread = GetWindowThreadProcessId(window, &mut current);
            if thread == 0 || current != pid || GetAncestor(window, GA_ROOT) != window {
                return Err("目标窗口已改变".into());
            }
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return Err("无法核对目标进程".into());
            }
            let lock = Self {
                hwnd: window,
                pid,
                thread,
                process,
            };
            let mut ts = [FILETIME::default(); 4];
            let ptr = ts.as_mut_ptr();
            if GetProcessTimes(process, ptr, ptr.add(1), ptr.add(2), ptr.add(3)) == 0
                || format!("{:08x}{:08x}", ts[0].dwHighDateTime, ts[0].dwLowDateTime) != birth
            {
                return Err("目标程序已重新启动".into());
            }
            Ok(lock)
        }
    }
    // CDC acknowledges queuing a release. Windows may apply it one HID poll later.
    // Never accept another command until all generated down states have actually cleared.
    pub fn released(&self, action: &Action) -> Result<bool> {
        let s = action.stroke()?;
        let key = usage_slice(&s)
            .iter()
            .copied()
            .filter_map(vk_for)
            .any(key_down);
        Ok(!key && s.button & mouse_down_mask() == 0)
    }
    // Wait until the physical keyboard/mouse state matches a requested state transition.
    pub fn state_matches(
        &self,
        previous: Option<&wire::Stroke>,
        next: Option<&wire::Stroke>,
    ) -> Result<bool> {
        let previous_keys = previous.map(usage_slice).unwrap_or(&[]);
        let next_keys = next.map(usage_slice).unwrap_or(&[]);
        if previous_keys
            .iter()
            .filter(|key| !next_keys.contains(key))
            .any(|&key| vk_for(key).is_some_and(key_down))
        {
            return Ok(false);
        }
        if next_keys
            .iter()
            .any(|&key| !vk_for(key).is_some_and(key_down))
        {
            return Ok(false);
        }
        let down = mouse_down_mask();
        let previous_button = previous.map_or(0, |stroke| stroke.button);
        let next_button = next.map_or(0, |stroke| stroke.button);
        if previous_button & !next_button & down != 0 || next_button & !down != 0 {
            return Ok(false);
        }
        Ok(true)
    }
    pub fn foreground(&self) -> bool {
        unsafe { GetForegroundWindow() == self.hwnd }
    }
    pub fn check(
        &self,
        action: Option<&Action>,
        before: bool,
        held: Option<&wire::Stroke>,
    ) -> Result<()> {
        let is_state_action = matches!(action, Some(Action::State { .. }));
        if let Some(stroke) = held {
            if stroke.motion != wire::STATE || !stroke.valid_v3() {
                return Err("无效的保持状态".into());
            }
        }
        let stroke = action.map(Action::stroke).transpose()?;
        let held_keys = held.map(usage_slice).unwrap_or(&[]);
        let held_button = held.map_or(0, |stroke| stroke.button);
        let action_keys = stroke.as_ref().map(usage_slice).unwrap_or(&[]);
        let action_button = stroke.as_ref().map_or(0, |stroke| stroke.button);
        let action_pointer = !is_state_action && stroke.as_ref().is_some_and(|s| s.is_pointer());
        let needs_cursor =
            needs_cursor_guard(held_button, action_button, is_state_action, action_pointer);
        if !is_state_action && held_button != 0 && action_pointer {
            return Err("保持鼠标键时不允许额外指针动作".into());
        }
        unsafe {
            let mut pid = 0;
            let mut exit = 0;
            if !self.foreground()
                || GetWindowThreadProcessId(self.hwnd, &mut pid) != self.thread
                || pid != self.pid
                || GetExitCodeProcess(self.process, &mut exit) == 0
                || exit != 259
                || IsWindowVisible(self.hwnd) == 0
                || IsIconic(self.hwnd) != 0
                || IsWindowEnabled(self.hwnd) == 0
            {
                return Err("目标不在前台、已最小化或身份改变".into());
            }
            let mut gui = GUITHREADINFO {
                cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            if GetGUIThreadInfo(0, &mut gui) == 0
                || gui.hwndActive != self.hwnd
                || gui.hwndFocus.is_null()
                || GetAncestor(gui.hwndFocus, GA_ROOT) != self.hwnd
                || gui.flags
                    & (GUI_INMENUMODE | GUI_INMOVESIZE | GUI_POPUPMENUMODE | GUI_SYSTEMMENUMODE)
                    != 0
            {
                return Err("焦点、菜单或拖动状态不允许输入".into());
            }
            let expected = |vk: u16| {
                !before
                    && stroke.as_ref().is_some_and(|s| {
                        s.usages.iter().any(|&k| k >= 224 && vk_for(k) == Some(vk))
                    })
            };
            if [
                VK_LMENU,
                VK_RMENU,
                VK_LCONTROL,
                VK_RCONTROL,
                VK_LSHIFT,
                VK_RSHIFT,
                VK_LWIN,
                VK_RWIN,
                VK_ESCAPE,
            ]
            .into_iter()
            .any(|k| key_down(k) && !expected(k))
            {
                return Err("检测到修饰键或人工接管".into());
            }
            if !gui.hwndCapture.is_null() {
                let owned_capture = (held_button != 0 || (!before && action_button != 0))
                    && GetAncestor(gui.hwndCapture, GA_ROOT) == self.hwnd;
                if before && !owned_capture {
                    return Err("按键或鼠标正被占用".into());
                }
                if needs_cursor && !owned_capture {
                    return Err("鼠标捕获目标已改变".into());
                }
            }
            if before {
                for &usage in action_keys {
                    if !owned_key(usage, held_keys, action_keys, before)
                        && vk_for(usage).is_some_and(key_down)
                    {
                        return Err("按键或鼠标正被占用".into());
                    }
                }
            }
            if [VK_LBUTTON, VK_RBUTTON, VK_MBUTTON, VK_XBUTTON1, VK_XBUTTON2]
                .into_iter()
                .enumerate()
                .any(|(index, vk)| {
                    key_down(vk) && !owned_button(1 << index, held_button, action_button, before)
                })
            {
                return Err("检测到未授权的鼠标按下".into());
            }
            if needs_cursor {
                self.cursor()?;
            }
            if !self.foreground() {
                return Err("目标窗口已切换".into());
            }
        }
        Ok(())
    }
}
pub(crate) fn vk_for(code: u8) -> Option<u16> {
    Some(match code {
        4..=29 => 0x41 + u16::from(code - 4),
        30..=38 => 0x31 + u16::from(code - 30),
        39 => 0x30,
        40 | 88 => VK_RETURN,
        42 => VK_BACK,
        43 => VK_TAB,
        44 => VK_SPACE,
        45 => VK_OEM_MINUS,
        46 => VK_OEM_PLUS,
        47 => VK_OEM_4,
        48 => VK_OEM_6,
        49 => VK_OEM_5,
        51 => VK_OEM_1,
        52 => VK_OEM_7,
        53 => VK_OEM_3,
        54 => VK_OEM_COMMA,
        55 => VK_OEM_PERIOD,
        56 => VK_OEM_2,
        58..=69 => VK_F1 + u16::from(code - 58),
        73 => VK_INSERT,
        74 => VK_HOME,
        75 => VK_PRIOR,
        76 => VK_DELETE,
        77 => VK_END,
        78 => VK_NEXT,
        79 => VK_RIGHT,
        80 => VK_LEFT,
        81 => VK_DOWN,
        82 => VK_UP,
        84 => VK_DIVIDE,
        85 => VK_MULTIPLY,
        86 => VK_SUBTRACT,
        87 => VK_ADD,
        89..=97 => VK_NUMPAD1 + u16::from(code - 89),
        98 => VK_NUMPAD0,
        99 => VK_DECIMAL,
        224 => VK_LCONTROL,
        225 => VK_LSHIFT,
        226 => VK_LMENU,
        228 => VK_RCONTROL,
        229 => VK_RSHIFT,
        230 => VK_RMENU,
        _ => return None,
    })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Bounds {
    left: i32,
    top: i32,
    width: i32,
    height: i32,
}
impl Bounds {
    fn from(r: RECT) -> Self {
        Self {
            left: r.left,
            top: r.top,
            width: r.right - r.left,
            height: r.bottom - r.top,
        }
    }
    fn map(self, aim: Aim) -> Result<[i32; 2]> {
        if (self.width, self.height) != (aim.width as i32, aim.height as i32)
            || self.width < 16
            || self.height < 16
            || self.width > 32768
            || self.height > 32768
            || aim.x > 32767
            || aim.y > 32767
        {
            return Err("画面与目标窗口尺寸不一致".into());
        }
        let axis = |n: u16, span: i32| (i32::from(n) * (span - 1) + 16383) / 32767;
        Ok([
            self.left + axis(aim.x, self.width),
            self.top + axis(aim.y, self.height),
        ])
    }
}
impl TargetLock {
    fn bounds(&self) -> Result<Bounds> {
        let mut r = RECT::default();
        let mut p = POINT::default();
        if unsafe {
            GetClientRect(self.hwnd, &mut r) == 0 || ClientToScreen(self.hwnd, &mut p) == 0
        } {
            return Err("目标客户区已失效".into());
        }
        Ok(Bounds {
            left: p.x,
            top: p.y,
            width: r.right,
            height: r.bottom,
        })
    }
    fn cursor(&self) -> Result<[i32; 2]> {
        let mut p = POINT::default();
        if unsafe { GetPhysicalCursorPos(&mut p) } == 0 {
            return Err("无法读取当前指针".into());
        }
        self.hit([p.x, p.y])?;
        Ok([p.x, p.y])
    }
    pub fn cursor_point(&self) -> Result<[i32; 2]> {
        self.cursor()
    }
    fn hit(&self, at: [i32; 2]) -> Result<()> {
        let b = self.bounds()?;
        if !client_contains(
            [b.left, b.top, b.left + b.width, b.top + b.height],
            at[0],
            at[1],
        ) || unsafe {
            GetAncestor(
                WindowFromPhysicalPoint(POINT { x: at[0], y: at[1] }),
                GA_ROOT,
            )
        } != self.hwnd
        {
            return Err("指针或落点超出目标客户区，或窗口被遮挡".into());
        }
        Ok(())
    }
    fn visual_point(&self, aim: Aim) -> Result<[i32; 2]> {
        let mut r = RECT::default();
        if unsafe {
            DwmGetWindowAttribute(
                self.hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS as u32,
                (&mut r as *mut RECT).cast(),
                std::mem::size_of::<RECT>() as u32,
            )
        } != 0
        {
            return Err("无法核对窗口物理边界".into());
        }
        Bounds::from(r).map(aim)
    }
    pub fn route(&self, action: &Action, aim: Option<Aim>) -> Result<Route<'_>> {
        if matches!(action, Action::State { .. }) {
            return Err("保持状态不通过定位路径".into());
        }
        let s = action.stroke()?;
        if matches!(action.pointer(), Pointer::Recognition) != aim.is_some() {
            return Err("定位与画面回执不匹配".into());
        }
        if s.twice
            && s.button != 0
            && u64::from(unsafe { GetDoubleClickTime() })
                <= u64::from(s.hold) + meridian_pico_wire::GAP_MS
        {
            return Err("当前系统双击间隔过短".into());
        }
        let bounds = self.bounds()?;
        let mut goal = None;
        let mut origin = None;
        if s.is_pointer() {
            let cur = self.cursor()?;
            origin = Some(cur);
            let pt = match *action.pointer() {
                Pointer::Current => cur,
                Pointer::Relative { x, y } | Pointer::DragBy { x, y } => [cur[0] + x, cur[1] + y],
                Pointer::Client { x, y } | Pointer::Drag { x, y } => {
                    [bounds.left + x, bounds.top + y]
                }
                Pointer::Recognition => self.visual_point(aim.ok_or("缺少识别框")?)?,
            };
            self.hit(pt)?;
            if s.motion != 0 {
                let rel = [pt[0] - bounds.left, pt[1] - bounds.top];
                if !client_contains([4, 4, bounds.width - 4, bounds.height - 4], rel[0], rel[1]) {
                    return Err("落点过于接近窗口边缘".into());
                }
            }
            goal = Some(pt);
        }
        Ok(Route {
            window: self,
            bounds,
            goal,
            settled: Cell::new(s.motion == 0),
            previous: Cell::new(origin),
            stalls: Cell::new(0),
            gain: Cell::new(0.5),
            distance: Cell::new(i32::MAX),
        })
    }
}
pub struct Route<'a> {
    window: &'a TargetLock,
    bounds: Bounds,
    goal: Option<[i32; 2]>,
    settled: Cell<bool>,
    previous: Cell<Option<[i32; 2]>>,
    stalls: Cell<u8>,
    gain: Cell<f64>,
    distance: Cell<i32>,
}
impl Route<'_> {
    pub fn guard(&self) -> Result<()> {
        if let Some(goal) = self.goal {
            if self.bounds != self.window.bounds()? {
                return Err("目标窗口移动或缩放".into());
            }
            self.window.hit(goal)?;
            if self.settled.get() && distance(self.window.cursor()?, goal) > 1 {
                return Err("指针偏离已确认的落点".into());
            }
        }
        Ok(())
    }
    pub fn next(&self, step: u8) -> Result<(i8, i8)> {
        let goal = self.goal.ok_or("未授权移动")?;
        if self.settled.get() {
            return Err("重复定位".into());
        }
        if step != 0 {
            std::thread::sleep(Duration::from_millis(2));
        }
        self.guard()?;
        let p = self.window.cursor()?;
        let diff = distance(p, goal);
        let prev = self.previous.replace(Some(p));
        if diff <= 1 {
            // A second physical sample prevents a late HID move from becoming a click.
            std::thread::sleep(Duration::from_millis(4));
            if distance(self.window.cursor()?, goal) > 1 {
                return Err("落点未稳定".into());
            }
            self.settled.set(true);
            return Ok((0, 0));
        }
        if step != 0 {
            if diff > self.distance.get() + 32 || prev.is_some_and(|old| distance(old, p) > 180) {
                return Err("指针被移动或加速度过大".into());
            }
            self.stalls.set(if prev == Some(p) {
                self.stalls.get() + 1
            } else {
                0
            });
            if self.stalls.get() >= 5 {
                return Err("指针无响应，不会点击".into());
            }
            self.gain
                .set(steering_gain(self.gain.get(), self.distance.get(), diff));
        }
        self.distance.set(diff);
        Ok(next_delta(p, goal, self.gain.get()))
    }
}
fn distance(a: [i32; 2], b: [i32; 2]) -> i32 {
    (b[0] - a[0]).abs().max((b[1] - a[1]).abs())
}
// Adjust only within the existing bounded stroke budget. Reduce gain after overshoot;
// a small physical response near the target means the pointer speed is low.
fn steering_gain(gain: f64, before: i32, after: i32) -> f64 {
    if after >= before {
        (gain * 0.65).max(0.14)
    } else if (7..=100).contains(&before) && (before - after) * 3 < before {
        (gain * 1.4).min(1.4)
    } else {
        gain
    }
}
fn next_delta(p: [i32; 2], goal: [i32; 2], gain: f64) -> (i8, i8) {
    let scale = gain.min(48.0 / f64::from(distance(p, goal).max(1)));
    let axis = |d: i32| {
        // A settled axis must not oscillate while the other one converges.
        if d.abs() <= 1 {
            0
        } else {
            (f64::from(d.abs()) * scale).round().max(1.) as i8 * d.signum() as i8
        }
    };
    (axis(goal[0] - p[0]), axis(goal[1] - p[1]))
}

fn client_contains([left, top, right, bottom]: [i32; 4], x: i32, y: i32) -> bool {
    (left..right).contains(&x) && (top..bottom).contains(&y)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recognition_mapping_uses_physical_bounds_including_negative_monitors() {
        let r = Bounds {
            left: -2560,
            top: -360,
            width: 2560,
            height: 1440,
        };
        let a = Aim {
            x: 0,
            y: 0,
            width: 2560,
            height: 1440,
        };
        assert_eq!(r.map(a).unwrap(), [-2560, -360]);
        assert_eq!(
            r.map(Aim {
                x: 32767,
                y: 32767,
                ..a
            })
            .unwrap(),
            [-1, 1079]
        );
        assert_eq!(
            r.map(Aim {
                x: 16384,
                y: 16384,
                ..a
            })
            .unwrap(),
            [-1280, 360]
        );
        assert!(r.map(Aim { width: 1280, ..a }).is_err());
        assert!(r.map(Aim { y: 32768, ..a }).is_err());
    }
    #[test]
    fn steering_converges_and_bounds_every_step() {
        for gain in [0.5_f64, 1., 1.25, 1.5, 2., 2.5] {
            for goal in [
                [2048, -2048],
                [1800, -1090],
                [-1750, 1990],
                [400, 400],
                [47, 0],
                [0, -142],
            ] {
                let mut at = [0, 0];
                let mut feedback = 0.5;
                // One final zero-delta confirmation must also fit the limit.
                for _ in 1..meridian_pico_wire::MAX_MOVE_STEPS {
                    if distance(at, goal) <= 1 {
                        break;
                    }
                    let before = distance(at, goal);
                    let (dx, dy) = next_delta(at, goal, feedback);
                    assert!(dx.unsigned_abs() <= 48 && dy.unsigned_abs() <= 48);
                    let scale = |v: i8| (f64::from(v) * gain).round() as i32;
                    at[0] += scale(dx);
                    at[1] += scale(dy);
                    feedback = steering_gain(feedback, before, distance(at, goal));
                }
                assert!(distance(at, goal) <= 1, "{at:?} to {goal:?} @ {gain}");
            }
        }
    }
    #[test]
    fn virtual_key_maps_cover_all_advertised_usages() {
        for (name, k) in meridian_pico_wire::KEYS {
            assert!(vk_for(k).is_some(), "{name}")
        }
        assert_eq!(vk_for(41), None);
    }
    #[test]
    fn client_boundary_is_exclusive() {
        assert!(client_contains([0, 0, 20, 10], 19, 9));
        for (x, y) in [(-1, 0), (20, 0), (0, 10), (0, -1)] {
            assert!(!client_contains([0, 0, 20, 10], x, y))
        }
    }
    #[test]
    fn null_window_cannot_bind() {
        assert!(TargetLock::bind(0, 42, "0").is_err())
    }

    #[test]
    fn held_ownership_allows_only_own_keys_and_buttons_in_the_right_phase() {
        assert!(owned_key(79, &[79], &[27], true));
        assert!(!owned_key(27, &[79], &[27], true));
        assert!(owned_key(27, &[79], &[27], false));
        assert!(owned_button(1, 1, 0, true));
        assert!(!owned_button(1, 0, 1, true));
        assert!(owned_button(1, 0, 1, false));
        assert!(!owned_button(2, 1, 2, true));
        assert!(owned_button(2, 1, 2, false));
        let state = Action::State {
            keys: vec!["ArrowRight".into(), "KeyX".into()],
            button: Some("left".into()),
        }
        .stroke()
        .unwrap();
        assert_eq!(usage_slice(&state), &[79, 27]);
        assert_eq!(state.button, 1);
    }

    #[test]
    fn cursor_guard_is_required_for_any_mouse_button_state_and_unaffected_for_keyboard_only() {
        assert!(!needs_cursor_guard(0, 0, true, false));
        assert!(!needs_cursor_guard(0, 0, false, false));
        assert!(needs_cursor_guard(0, 1, true, true));
        assert!(needs_cursor_guard(1, 0, true, true));
        assert!(needs_cursor_guard(1, 0, true, false));
        assert!(needs_cursor_guard(1, 1, true, true));
        assert!(needs_cursor_guard(1, 0, false, false));
        assert!(needs_cursor_guard(0, 0, false, true));
        assert!(!anchor_moved([10, 20], [10, 20]));
        assert!(anchor_moved([10, 20], [10, 21]));
    }

    #[test]
    #[ignore = "registers the local stop hotkey on an interactive Windows desktop"]
    fn hotkey_collision_and_stop_event() {
        use windows_sys::Win32::System::Threading::GetCurrentThreadId;
        let emergency = Emergency::register().unwrap();
        assert!(std::thread::spawn(|| Emergency::register().is_err())
            .join()
            .unwrap());
        assert!(emergency.check().is_ok());
        // Post only to this test's worker queue. No keystrokes, no desktop-wide input.
        unsafe {
            assert_ne!(
                PostThreadMessageW(GetCurrentThreadId(), WM_HOTKEY, STOP_ID as usize, 0),
                0
            );
        }
        assert!(emergency.check().is_err());
        drop(emergency);
        assert!(Emergency::register().is_ok());
    }
}
