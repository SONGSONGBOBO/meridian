//! A separate, visible Win32 input target. Only fixed on-screen drills are accepted.
//! No external window, text capture, network input or arbitrary action parameters.
use crate::{
    run::{Permit, Worker},
    Action, Aim, Gesture, Pointer, Result,
};
use serde::{Deserialize, Serialize};
use std::{
    mem::size_of,
    ptr::{null, null_mut},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{FILETIME, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::{
            Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS},
            Gdi::*,
        },
        System::{
            LibraryLoader::GetModuleHandleW,
            Threading::{GetCurrentProcess, GetProcessTimes},
        },
        UI::{
            HiDpi::{SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2},
            Input::KeyboardAndMouse::*,
            WindowsAndMessaging::*,
        },
    },
};

const WIDTH: i32 = 656;
const HEIGHT: i32 = 396;
static BUSY: AtomicBool = AtomicBool::new(false);
struct Busy;
impl Drop for Busy {
    fn drop(&mut self) {
        BUSY.store(false, Ordering::Release)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Drill {
    Keyboard,
    Mouse,
    Position,
    Cancel,
}
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ResultRow {
    pub label: String,
    pub events: usize,
    pub elapsed_ms: u64,
    pub position: Option<[i32; 2]>,
}

fn strokes(which: Drill) -> Vec<Gesture> {
    let key = |name: &str| Gesture {
        keys: vec![name.into()],
        ..Gesture::default()
    };
    let button = |name: &str| Gesture {
        button: Some(name.into()),
        ..Gesture::default()
    };
    let wheel = |amount| Gesture {
        wheel: amount,
        ..Gesture::default()
    };
    match which {
        Drill::Keyboard => vec![
            Gesture {
                held: vec!["ArrowRight".into()],
                lead_ms: 120,
                tail_ms: 140,
                ..key("KeyX")
            },
            Gesture {
                keys: vec!["KeyZ".into(), "KeyC".into()],
                hold_ms: 150,
                ..Gesture::default()
            },
            Gesture {
                twice: true,
                ..key("ArrowUp")
            },
            Gesture {
                hold_ms: 420,
                ..key("KeyW")
            },
            Gesture {
                held: vec!["ShiftLeft".into()],
                lead_ms: 40,
                tail_ms: 60,
                ..key("KeyD")
            },
        ],
        Drill::Mouse => vec![
            button("right"),
            button("middle"),
            button("back"),
            button("forward"),
            wheel(1),
        ],
        Drill::Position => vec![
            Gesture {
                pointer: Pointer::Relative { x: 20, y: -12 },
                ..Gesture::default()
            },
            Gesture {
                pointer: Pointer::Client {
                    x: WIDTH / 2 - 22,
                    y: HEIGHT / 2,
                },
                twice: true,
                ..button("left")
            },
            Gesture {
                keys: vec!["KeyX".into()],
                pointer: Pointer::Recognition,
                ..button("left")
            },
            Gesture {
                pointer: Pointer::DragBy { x: 24, y: 12 },
                ..button("left")
            },
            wheel(-1),
        ],
        Drill::Cancel => vec![Gesture {
            hold_ms: 2200,
            ..key("KeyX")
        }],
    }
}
pub fn description(d: Drill) -> String {
    strokes(d)
        .into_iter()
        .map(|g| Action::Stroke(g).label())
        .collect::<Vec<_>>()
        .join("\n")
}

// Per-window state. No approval carries over to a newly opened test window.
const WAITING: isize = 0;
const START_REQUESTED: isize = 1;
const CANCELLED: isize = 2;
const LOST_FOCUS: isize = 3;

fn window_origin(p: POINT, work: RECT) -> [i32; 2] {
    let pos = |v: i32, lo: i32, hi: i32, span: i32| (v - span / 2).clamp(lo, (hi - span).max(lo));
    [
        pos(p.x, work.left, work.right, WIDTH),
        pos(p.y, work.top, work.bottom, HEIGHT),
    ]
}

fn approved_state(current: isize, id: i32, real_button: bool, foreground: bool) -> isize {
    if current != WAITING || !real_button {
        return current;
    }
    match id {
        IDCANCEL => CANCELLED,
        IDOK if foreground => START_REQUESTED,
        _ => WAITING,
    }
}

unsafe extern "system" fn procedure(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    if msg == WM_COMMAND && (w >> 16) == BN_CLICKED as usize {
        let id = (w & 0xffff) as i32;
        let real_button = l != 0 && GetDlgItem(hwnd, id) == l as HWND;
        let next = approved_state(
            GetWindowLongPtrW(hwnd, GWLP_USERDATA),
            id,
            real_button,
            GetForegroundWindow() == hwnd,
        );
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, next);
        return 0;
    }
    if msg == WM_ACTIVATE
        && (w & 0xffff) == WA_INACTIVE as usize
        && GetWindowLongPtrW(hwnd, GWLP_USERDATA) == START_REQUESTED
    {
        // Latch even a brief loss of activation after consent, including while
        // the host is checking the serial port. Never automatically resume.
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, LOST_FOCUS);
    }
    if msg == WM_CLOSE {
        ShowWindow(hwnd, SW_HIDE);
        return 0;
    }
    if msg == WM_PAINT {
        let mut ps = PAINTSTRUCT::default();
        let dc = BeginPaint(hwnd, &mut ps);
        let mut r = RECT::default();
        GetClientRect(hwnd, &mut r);
        let bg = CreateSolidBrush(0x392920);
        FillRect(dc, &r, bg);
        DeleteObject(bg);
        let mut caption = [0u16; 512];
        let len = GetWindowTextW(hwnd, caption.as_mut_ptr(), 512);
        let font = CreateFontW(
            -17,
            0,
            0,
            0,
            FW_NORMAL as i32,
            0,
            0,
            0,
            DEFAULT_CHARSET.into(),
            0,
            0,
            CLEARTYPE_QUALITY.into(),
            0,
            w!("Microsoft YaHei UI"),
        );
        let old_font = SelectObject(dc, font);
        SetBkMode(dc, TRANSPARENT as i32);
        SetTextColor(dc, 0xFAFAFA);
        r.left += 26;
        r.right -= 26;
        r.top += 22;
        r.bottom = HEIGHT - 70;
        DrawTextW(
            dc,
            caption.as_ptr(),
            len,
            &mut r,
            DT_LEFT | DT_WORDBREAK | DT_NOPREFIX,
        );
        let mut band = RECT {
            left: 0,
            top: 0,
            right: 6,
            bottom: HEIGHT,
        };
        let brush = CreateSolidBrush(0xB1CC56);
        FillRect(dc, &band, brush);
        DeleteObject(brush);
        band.left = 26;
        let waiting = !GetDlgItem(hwnd, IDOK).is_null();
        band.right = if waiting { WIDTH - 304 } else { r.right };
        band.top = HEIGHT - 48;
        SetTextColor(dc, 0xDFCAB9);
        DrawTextW(
            dc,
            if waiting {
                w!("Esc  取消     ·     60 秒后自动关闭")
            } else {
                w!("Esc  停止     ·     请勿移动指针或切换应用")
            },
            -1,
            &mut band,
            DT_LEFT | DT_SINGLELINE,
        );
        if !font.is_null() {
            SelectObject(dc, old_font);
            DeleteObject(font);
        }
        EndPaint(hwnd, &ps);
        return 0;
    }
    if matches!(
        msg,
        WM_XBUTTONDOWN
            | WM_XBUTTONUP
            | WM_RBUTTONUP
            | WM_CONTEXTMENU
            | WM_APPCOMMAND
            | WM_SYSKEYDOWN
            | WM_SYSKEYUP
    ) {
        return 1;
    }
    DefWindowProcW(hwnd, msg, w, l)
}
pub(crate) struct Panel {
    pub(crate) hwnd: HWND,
}
impl Drop for Panel {
    fn drop(&mut self) {
        unsafe {
            DestroyWindow(self.hwnd);
        }
    }
}
impl Panel {
    pub(crate) fn new(owner: HWND) -> Result<Self> {
        unsafe {
            if SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2).is_null() {
                return Err("无法启用显示器坐标".into());
            }
            let h = GetModuleHandleW(null());
            let name = w!("MeridianUsbPadV2");
            let class = WNDCLASSW {
                lpfnWndProc: Some(procedure),
                hInstance: h,
                lpszClassName: name,
                hCursor: LoadCursorW(null_mut(), IDC_CROSS),
                ..Default::default()
            };
            RegisterClassW(&class);
            let mut p = POINT::default();
            if GetPhysicalCursorPos(&mut p) == 0 {
                return Err("无法读取指针".into());
            }
            let mut monitor = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(MonitorFromPoint(p, MONITOR_DEFAULTTONEAREST), &mut monitor) == 0 {
                return Err("无法确定测试窗口所在显示器".into());
            }
            let [x, y] = window_origin(p, monitor.rcWork);
            if !owner.is_null() {
                let mut pid = 0;
                if GetWindowThreadProcessId(owner, &mut pid) == 0
                    || pid != std::process::id()
                    || IsWindowVisible(owner) == 0
                    || IsIconic(owner) != 0
                {
                    return Err("请保持 Meridian 主窗口可见".into());
                }
            }
            let wnd = CreateWindowExW(
                if owner.is_null() { WS_EX_APPWINDOW } else { 0 },
                name,
                w!("Meridian · Pico 2 W 键鼠实测"),
                WS_POPUP | WS_CLIPCHILDREN,
                x,
                y,
                WIDTH,
                HEIGHT,
                owner,
                null_mut(),
                h,
                null(),
            );
            if wnd.is_null() {
                return Err("无法打开键鼠测试窗口".into());
            }
            ShowWindow(wnd, SW_SHOWNORMAL);
            if owner.is_null() {
                // The opt-in command-line fixture has no desktop owner.
                SetForegroundWindow(wnd);
                SetFocus(wnd);
            }
            Ok(Self { hwnd: wnd })
        }
    }
    pub(crate) fn display(&self, text: &str) {
        let s = format!(
            "Meridian     /     Pico 2 W                                     键鼠实测\n\n{text}\0"
        );
        let w = s.encode_utf16().collect::<Vec<_>>();
        unsafe {
            SetWindowTextW(self.hwnd, w.as_ptr());
            InvalidateRect(self.hwnd, null(), 0);
            UpdateWindow(self.hwnd);
        }
    }
    // Consent and input share one top-level HWND. Returning from a separate dialog
    // used to activate the WebView between the first two foreground checks.
    fn confirm(&self, serial: &str, drill: Drill) -> Result<()> {
        let suffix = serial.get(12..16).ok_or("设备编号无效")?;
        let label = match drill {
            Drill::Keyboard => "键盘组合",
            Drill::Mouse => "鼠标与滚轮",
            Drill::Position => "定位与拖动",
            Drill::Cancel => "中途急停",
        };
        self.display(&format!(
            "{label}     ·     设备尾号 {suffix}\n\n本次会产生真实 USB 输入，仅在此测试窗口内执行。\n\n{}\n\n点击「开始实测」后请松开键鼠，不要切换窗口。",
            description(drill)
        ));
        self.controls(None, "开始实测", || Ok(()))
    }

    pub(crate) fn confirm_steps(
        &self,
        heading: &str,
        list: &str,
        live: impl Fn() -> Result<()>,
    ) -> Result<()> {
        self.display(heading);
        self.controls(Some(list), "开始实测", live)
    }

    fn controls(
        &self,
        list: Option<&str>,
        confirm_label: &str,
        live: impl Fn() -> Result<()>,
    ) -> Result<()> {
        unsafe {
            let mut details = null_mut();
            if let Some(text) = list {
                // Keep a long list of chords or executable paths readable without
                // truncating the confirmation or creating a second top-level window.
                let lines = text.replace('\n', "\r\n");
                let wide = lines.encode_utf16().chain([0]).collect::<Vec<_>>();
                details = CreateWindowExW(
                    WS_EX_CLIENTEDGE,
                    w!("EDIT"),
                    wide.as_ptr(),
                    WS_CHILD
                        | WS_VISIBLE
                        | WS_VSCROLL
                        | ES_READONLY as u32
                        | ES_MULTILINE as u32
                        | ES_AUTOVSCROLL as u32,
                    26,
                    142,
                    WIDTH - 52,
                    HEIGHT - 222,
                    self.hwnd,
                    9usize as HMENU,
                    GetModuleHandleW(null()),
                    null(),
                );
                if details.is_null() {
                    return Err("无法显示测试步骤".into());
                }
                SendMessageW(
                    details,
                    WM_SETFONT,
                    GetStockObject(DEFAULT_GUI_FONT) as WPARAM,
                    1,
                );
            }
            let button = |id: i32, x, text: &str| {
                let wide: Vec<u16> = text.encode_utf16().chain([0]).collect();
                CreateWindowExW(
                    0,
                    w!("BUTTON"),
                    wide.as_ptr(),
                    WS_CHILD | WS_VISIBLE | WS_TABSTOP,
                    x,
                    HEIGHT - 66,
                    124,
                    40,
                    self.hwnd,
                    id as usize as HMENU,
                    GetModuleHandleW(null()),
                    null(),
                )
            };
            let cancel = button(IDCANCEL, WIDTH - 294, "取消");
            let begin = button(IDOK, WIDTH - 154, confirm_label);
            if begin.is_null() || cancel.is_null() {
                return Err("无法创建实测确认控件".into());
            }
            let font = GetStockObject(DEFAULT_GUI_FONT);
            for b in [begin, cancel] {
                SendMessageW(b, WM_SETFONT, font as WPARAM, 1);
            }
            // Merely opening this window must never authorize input, even with
            // the key that invoked the WebView button still physically held.
            SetFocus(cancel);
            let deadline = Instant::now() + Duration::from_secs(60);
            loop {
                let mut msg = MSG::default();
                while PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                    if msg.message == WM_QUIT
                        || msg.message == WM_CLOSE
                        || (msg.message == WM_KEYDOWN && msg.wParam == VK_ESCAPE as usize)
                    {
                        return Err("已取消实测".into());
                    }
                    if msg.message == WM_KEYDOWN && msg.wParam == VK_TAB as usize {
                        SetFocus(if GetFocus() == begin { cancel } else { begin });
                    } else {
                        TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                }
                live()?;
                if !self.visible() || Instant::now() >= deadline {
                    return Err("实测确认已关闭或超时，未发送输入".into());
                }
                match GetWindowLongPtrW(self.hwnd, GWLP_USERDATA) {
                    START_REQUESTED => break,
                    CANCELLED => return Err("已取消实测".into()),
                    LOST_FOCUS => return Err("实测确认时已切换窗口，未发送输入".into()),
                    _ => {}
                }
                MsgWaitForMultipleObjects(0, null(), 0, 100, QS_ALLINPUT);
            }
            self.require_foreground()?;
            SetFocus(self.hwnd);
            DestroyWindow(begin);
            DestroyWindow(cancel);
            if !details.is_null() {
                DestroyWindow(details);
            }
            self.require_foreground()?;
        }
        Ok(())
    }
    fn visible(&self) -> bool {
        unsafe { IsWindowVisible(self.hwnd) != 0 && IsIconic(self.hwnd) == 0 }
    }
    pub(crate) fn require_foreground(&self) -> Result<()> {
        if !self.visible()
            || unsafe {
                GetForegroundWindow() != self.hwnd
                    || GetWindowLongPtrW(self.hwnd, GWLP_USERDATA) == LOST_FOCUS
            }
        {
            return Err("测试窗口失去前台，已停止。请重新选择测试并保持专窗在前台".into());
        }
        Ok(())
    }
    fn center(&self) -> Result<Aim> {
        let mut r = RECT::default();
        if unsafe {
            DwmGetWindowAttribute(
                self.hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS as u32,
                (&mut r as *mut RECT).cast(),
                size_of::<RECT>() as u32,
            )
        } != 0
        {
            return Err("无法读取测试画面".into());
        }
        Ok(Aim {
            x: 16384,
            y: 16384,
            width: (r.right - r.left) as u32,
            height: (r.bottom - r.top) as u32,
        })
    }
    pub(crate) fn point(&self) -> Result<[i32; 2]> {
        let mut p = POINT::default();
        unsafe {
            if GetPhysicalCursorPos(&mut p) == 0
                || WindowFromPhysicalPoint(p) != self.hwnd
                || ScreenToClient(self.hwnd, &mut p) == 0
            {
                return Err("指针离开测试窗口".into());
            }
        }
        Ok([p.x, p.y])
    }
    pub(crate) fn pump(&self, events: &mut Vec<i32>) -> Result<()> {
        unsafe {
            let mut m = MSG::default();
            while PeekMessageW(&mut m, null_mut(), 0, 0, PM_REMOVE) != 0 {
                if m.hwnd == self.hwnd {
                    let key = match m.message {
                        WM_KEYDOWN | WM_KEYUP | WM_SYSKEYDOWN | WM_SYSKEYUP => {
                            if m.wParam == usize::from(VK_ESCAPE) {
                                return Err("用户已停止测试".into());
                            }
                            let down = matches!(m.message, WM_KEYDOWN | WM_SYSKEYDOWN);
                            // Windows may hand WM_KEYDOWN to the active IME. Query the original
                            // VK on this window before TranslateMessage, without altering the IME.
                            let key = if down && m.wParam == usize::from(VK_PROCESSKEY) {
                                windows_sys::Win32::UI::Input::Ime::ImmGetVirtualKey(self.hwnd)
                                    as i32
                            } else {
                                m.wParam as i32
                            };
                            if key_event(down, m.lParam) == 0 {
                                0
                            } else if down {
                                key
                            } else {
                                -key
                            }
                        }
                        WM_LBUTTONDOWN => 1,
                        WM_LBUTTONUP => -1,
                        WM_RBUTTONDOWN => 2,
                        WM_RBUTTONUP => -2,
                        WM_MBUTTONDOWN => 4,
                        WM_MBUTTONUP => -4,
                        WM_XBUTTONDOWN | WM_XBUTTONUP => {
                            let button = if m.wParam >> 16 == 1 { 5 } else { 6 };
                            if m.message == WM_XBUTTONDOWN {
                                button
                            } else {
                                -button
                            }
                        }
                        WM_MOUSEWHEEL => {
                            if (m.wParam >> 16) as i16 > 0 {
                                1000
                            } else {
                                -1000
                            }
                        }
                        // Holding a character key repeats WM_CHAR; repeats and
                        // composed characters are not authorization input.
                        WM_CHAR | WM_DEADCHAR => 0,
                        WM_CLOSE => return Err("测试窗口已关闭".into()),
                        _ => 0,
                    };
                    if key != 0 {
                        events.push(key)
                    }
                }
                DispatchMessageW(&m);
            }
            if GetWindowLongPtrW(self.hwnd, GWLP_USERDATA) != WAITING {
                self.require_foreground()?;
            } else if !self.visible() {
                return Err("测试窗口已隐藏".into());
            }
        }
        Ok(())
    }
}
/// Native confirmation for non-input plans (for example a visual grant).
/// The plan body uses the same scrollable read-only field as key tests so all
/// resolved actions remain reviewable without pushing the buttons off-screen.
pub fn confirm_plan(
    owner: usize,
    heading: &str,
    body: &str,
    live: impl Fn() -> Result<()>,
) -> Result<()> {
    if owner == 0 {
        return Err("缺少确认窗口所有者".into());
    }
    let panel = Panel::new(owner as HWND)?;
    panel.display(heading);
    panel.controls(Some(body), "确认执行", live)
}
pub(crate) fn birth() -> Result<String> {
    let mut tm = [FILETIME::default(); 4];
    let p = tm.as_mut_ptr();
    if unsafe { GetProcessTimes(GetCurrentProcess(), p, p.add(1), p.add(2), p.add(3)) } == 0 {
        return Err("无法确认测试窗口进程".into());
    }
    Ok(format!(
        "{:08x}{:08x}",
        tm[0].dwHighDateTime, tm[0].dwLowDateTime
    ))
}
pub(crate) fn key_event(down: bool, lparam: isize) -> i32 {
    if down && lparam & (1 << 30) != 0 {
        0
    } else if down {
        1
    } else {
        -1
    }
}
pub(crate) fn key_id(key: &str) -> i32 {
    let vk = crate::wire::KEYS
        .iter()
        .find(|pair| pair.0 == key)
        .and_then(|pair| crate::safety::vk_for(pair.1));
    i32::from(match vk {
        Some(VK_LSHIFT | VK_RSHIFT) => VK_SHIFT,
        Some(VK_LCONTROL | VK_RCONTROL) => VK_CONTROL,
        Some(VK_LMENU | VK_RMENU) => VK_MENU,
        Some(v) => v,
        None => 0,
    })
}
pub(crate) fn button_id(button: &str) -> i32 {
    match button {
        "left" => 1,
        "right" => 2,
        "middle" => 4,
        "back" => 5,
        "forward" => 6,
        _ => 0,
    }
}
pub(crate) fn control_down(id: i32) -> bool {
    id > 0 && id < 256 && unsafe { GetAsyncKeyState(id) < 0 }
}
pub(crate) fn expected(g: &Gesture) -> Vec<i32> {
    let mut ids: Vec<i32> = g.keys.iter().chain(&g.held).map(|k| key_id(k)).collect();
    if let Some(b) = &g.button {
        ids.push(button_id(b))
    }
    let mut e = vec![];
    for id in ids {
        e.extend([id, -id])
    }
    if g.twice {
        e.extend_from_within(..)
    }
    if g.wheel != 0 {
        e.push(1000 * i32::from(g.wheel.signum()))
    }
    e.sort();
    e
}
fn feedback(events: &[i32]) -> String {
    events
        .iter()
        .map(|n| {
            let key = match n.abs() {
                1 => "左键".to_string(),
                2 => "右键".into(),
                4 => "中键".into(),
                5 => "后退".into(),
                6 => "前进".into(),
                16 => "Shift".into(),
                39 => "→".into(),
                38 => "↑".into(),
                1000 => {
                    return if *n > 0 {
                        "滚轮 ↑".into()
                    } else {
                        "滚轮 ↓".into()
                    }
                }
                v => char::from_u32(v as u32).unwrap_or('?').to_string(),
            };
            format!("{}{}", key, if *n < 0 { " 松开" } else { " 按下" })
        })
        .collect::<Vec<_>>()
        .join("   ")
}
/// The CLI requires its own explicit --own-window opt-in.
pub fn run(serial: String, drill: Drill) -> Result<Vec<ResultRow>> {
    run_inner(serial, drill, None, || Ok(()))
}

/// Desktop tests always require a fresh in-window confirmation before opening USB.
pub fn run_desktop(
    serial: String,
    drill: Drill,
    owner: usize,
    validate: impl FnOnce() -> Result<()>,
) -> Result<Vec<ResultRow>> {
    if owner == 0 || serial.len() != 16 || !serial.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("测试窗口或设备编号无效".into());
    }
    run_inner(serial, drill, Some(owner), validate)
}

fn run_inner(
    serial: String,
    drill: Drill,
    owner: Option<usize>,
    validate: impl FnOnce() -> Result<()>,
) -> Result<Vec<ResultRow>> {
    if BUSY.swap(true, Ordering::AcqRel) {
        return Err("另一项键鼠测试正在运行".into());
    }
    let _busy = Busy;
    let panel = Panel::new(owner.unwrap_or(0) as HWND)?;
    if owner.is_some() {
        panel.confirm(&serial, drill)?;
        validate()?;
        panel.require_foreground()?;
        panel
            .point()
            .map_err(|_| "请在专窗内点击「开始实测」并保持指针不动，未发送输入".to_string())?;
    }
    let steps = strokes(drill);
    panel.display("正在核对实际窗口与开发板\n\n请保持本窗口在前台，不要切换窗口或移动指针。");
    let w = Worker::launch(
        Permit {
            serial,
            hwnd: panel.hwnd as usize,
            pid: std::process::id(),
            birth: birth()?,
            actions: steps.iter().cloned().map(Action::Stroke).collect(),
            limit: steps.len() as u8,
        },
        || true,
    )?;
    let mut events = vec![];
    let mut results = vec![];
    let start = Instant::now();
    loop {
        panel.pump(&mut events)?;
        let state = w.poll()?;
        if state.stopped {
            return Err(state.message);
        }
        if !events.is_empty() {
            return Err("测试开始前收到额外输入".into());
        }
        if state.ready && start.elapsed() >= Duration::from_millis(750) {
            break;
        }
        if start.elapsed() > Duration::from_secs(12) {
            return Err("未取得测试焦点".into());
        }
        thread::sleep(Duration::from_millis(5));
    }
    for (i, g) in steps.iter().enumerate() {
        let action = Action::Stroke(g.clone());
        let title = format!("{} / {}      {}", i + 1, steps.len(), action.label());
        panel.display(&title);
        let original = panel.point()?;
        let aim = if g.pointer == Pointer::Recognition {
            Some(panel.center()?)
        } else {
            None
        };
        let exp = expected(g);
        let t = Instant::now();
        let mut ack = false;
        let mut cancelled = false;
        if owner.is_some() {
            panel.require_foreground()?;
        }
        let rx = w.submit_at(action.clone(), aim)?;
        let mut last = 0;
        let mut done = None;
        loop {
            panel.pump(&mut events)?;
            if events.len() != last {
                last = events.len();
                panel.display(&format!("{title}\n\n{}", feedback(&events)));
            }
            if events.len() > exp.len() {
                return Err(format!("{title} · 检测到外部输入"));
            }
            if drill == Drill::Cancel
                && !cancelled
                && events.contains(&88)
                && t.elapsed() > Duration::from_millis(160)
            {
                w.stop();
                cancelled = true
            }
            let state = w.poll()?;
            if state.stopped && !cancelled {
                return Err(format!("{title} · {}", state.message));
            }
            if let Ok(r) = rx.try_recv() {
                if cancelled {
                    if r.is_ok() {
                        return Err("急停动作不应成功".into());
                    }
                } else if usize::from(r?) != i + 1 {
                    return Err("回执序号错误".into());
                } else {
                    ack = true
                }
            }
            if (ack || cancelled)
                && events.len() == exp.len()
                && done.get_or_insert_with(Instant::now).elapsed() > Duration::from_millis(45)
            {
                break;
            }
            if t.elapsed() > Duration::from_secs(5)
                || (cancelled && t.elapsed() > Duration::from_millis(750))
            {
                return Err(format!("{title} · 超时，已收到 {}", feedback(&events)));
            }
            thread::sleep(Duration::from_millis(2));
        }
        let elapsed_ms = t.elapsed().as_millis() as u64;
        let actual = panel.point()?;
        let goal = match g.pointer {
            Pointer::Client { x, y } => Some([x, y]),
            Pointer::Relative { x, y } | Pointer::DragBy { x, y } => {
                Some([original[0] + x, original[1] + y])
            }
            Pointer::Recognition => Some([WIDTH / 2, HEIGHT / 2]),
            _ => None,
        };
        if goal.is_some_and(|target| target.iter().zip(actual).any(|(a, b)| a.abs_diff(b) > 1)) {
            return Err(format!("{title} · 落点偏离"));
        }
        for &vk in &events {
            if vk > 0 && vk < 256 && unsafe { GetAsyncKeyState(vk) } < 0 {
                return Err("检测到残留按下状态".into());
            }
        }
        if !g.held.is_empty() && (events.first() != events.last().map(|n| -n).as_ref()) {
            return Err("保持键释放次序异常".into());
        }
        events.sort();
        if events != exp {
            return Err(format!(
                "{title} · 窗口事件不符，收到 {events:?}，预期 {exp:?}"
            ));
        }
        results.push(ResultRow {
            label: action.label(),
            events: events.len(),
            elapsed_ms,
            position: goal.map(|_| actual),
        });
        events.clear();
        if i + 1 < steps.len() {
            thread::sleep(Duration::from_millis(95));
        }
    }
    w.stop();
    panel.display("测试完成 · 已核对窗口事件\n\n动作已解除，窗口即将关闭。");
    thread::sleep(Duration::from_millis(350));
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_requires_local_owner_and_exact_serial_before_showing_a_pad() {
        for (serial, owner) in [
            ("0000000000000000", 0),
            ("", 1),
            ("000000000000000!", 1),
            ("00000000000000000", 1),
        ] {
            assert!(run_desktop(serial.into(), Drill::Cancel, owner, || {
                panic!("invalid request reached the approval stage")
            })
            .is_err());
        }
    }

    #[test]
    fn only_the_actual_start_button_in_the_foreground_can_approve() {
        for id in [IDOK, IDCANCEL, IDYES, 0, 1001] {
            for child in [true, false] {
                for foreground in [true, false] {
                    let state = approved_state(WAITING, id, child, foreground);
                    assert_eq!(state == START_REQUESTED, id == IDOK && child && foreground);
                    assert_eq!(state == CANCELLED, id == IDCANCEL && child);
                }
            }
        }
    }

    #[test]
    fn activation_cannot_restart_a_cancelled_or_interrupted_test() {
        for terminal in [CANCELLED, LOST_FOCUS] {
            assert_eq!(approved_state(terminal, IDOK, true, true), terminal);
        }
        assert_eq!(approved_state(WAITING, IDOK, false, true), WAITING);
    }

    #[test]
    fn the_confirmation_controls_fit_near_screen_edges_and_negative_monitors() {
        for (left, top, right, bottom) in [
            (0, 0, 3840, 2100),
            (-1080, -440, 0, 1400),
            (4920, 0, 8760, 2120),
        ] {
            for x in [left, (left + right) / 2, right - 1] {
                for y in [top, (top + bottom) / 2, bottom - 1] {
                    let [u, v] = window_origin(
                        POINT { x, y },
                        RECT {
                            left,
                            top,
                            right,
                            bottom,
                        },
                    );
                    assert!(u >= left && v >= top && u + WIDTH <= right && v + HEIGHT <= bottom);
                    assert!((u..u + WIDTH).contains(&x) && (v..v + HEIGHT).contains(&y));
                }
            }
        }
    }
}
