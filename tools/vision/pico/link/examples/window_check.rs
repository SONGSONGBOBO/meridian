//! Visible private test window. No input unless --exercise is explicitly supplied.
//! Only Space and one current-pointer left click inside this process are allowed.
#[cfg(not(windows))]
fn main() {}
#[cfg(windows)]
fn main() -> Result<(), String> {
    win::test()
}
#[cfg(windows)]
mod win {
    use meridian_pico_link::{
        run::{Permit, Worker},
        Action,
    };
    use std::{
        env,
        ptr::{null, null_mut},
        sync::atomic::{AtomicUsize, Ordering::SeqCst},
        thread,
        time::{Duration, Instant},
    };
    use windows_sys::{
        core::w,
        Win32::{
            Foundation::{FILETIME, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
            Graphics::Gdi::*,
            System::{
                LibraryLoader::GetModuleHandleW,
                Threading::{GetCurrentProcess, GetProcessTimes},
            },
            UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
        },
    };

    static COUNT: AtomicUsize = AtomicUsize::new(0);
    static BAD: AtomicUsize = AtomicUsize::new(0);
    const COLORS: [u32; 3] = [0x7a4424, 0x636111, 0x385711];
    unsafe extern "system" fn handler(wnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
        if msg == WM_PAINT {
            let mut ps = PAINTSTRUCT::default();
            let dc = BeginPaint(wnd, &mut ps);
            let mut r = RECT::default();
            GetClientRect(wnd, &mut r);
            let n = (COUNT.load(SeqCst) / 2).min(2);
            let bg = CreateSolidBrush(COLORS[n]);
            FillRect(dc, &r, bg);
            DeleteObject(bg);
            SetBkMode(dc, TRANSPARENT as i32);
            SetTextColor(dc, 0xffffff);
            let title = match n {
                0 => w!("Meridian  ·  Pico 2 W    专用测试窗口    Esc 停止"),
                1 => w!("已收到并释放空格键    请保持指针位置"),
                _ => w!("按键、点击均已释放    测试结束"),
            };
            DrawTextW(
                dc,
                title,
                -1,
                &mut r,
                DT_SINGLELINE | DT_CENTER | DT_VCENTER,
            );
            EndPaint(wnd, &ps);
            return 0;
        }
        if matches!(
            msg,
            WM_KEYDOWN
                | WM_KEYUP
                | WM_LBUTTONDOWN
                | WM_LBUTTONUP
                | WM_RBUTTONDOWN
                | WM_CLOSE
                | WM_SYSKEYDOWN
        ) {
            let n = COUNT.load(SeqCst);
            if Some(&msg) != [WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN, WM_LBUTTONUP].get(n)
                || (n < 2 && w != usize::from(VK_SPACE))
                || GetForegroundWindow() != wnd
            {
                BAD.store(1, SeqCst);
            } else {
                COUNT.store(n + 1, SeqCst);
                InvalidateRect(wnd, null(), 0);
                UpdateWindow(wnd);
            }
            return 0;
        }
        DefWindowProcW(wnd, msg, w, l)
    }
    struct Pad(HWND);
    impl Drop for Pad {
        fn drop(&mut self) {
            unsafe {
                DestroyWindow(self.0);
            }
        }
    }
    impl Pad {
        fn new() -> Result<Self, String> {
            unsafe {
                let h = GetModuleHandleW(null());
                let name = w!("MeridianPicoAcceptancePad");
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(handler),
                    hInstance: h,
                    lpszClassName: name,
                    hCursor: LoadCursorW(null_mut(), IDC_ARROW),
                    ..Default::default()
                };
                if RegisterClassW(&wc) == 0 {
                    return Err("window class unavailable".into());
                }
                let mut p = POINT::default();
                if GetCursorPos(&mut p) == 0 {
                    return Err("cursor unavailable".into());
                }
                let hwnd = CreateWindowExW(
                    WS_EX_APPWINDOW,
                    name,
                    w!("Meridian Pico 2 W · 硬件测试"),
                    WS_POPUP | WS_VISIBLE,
                    p.x - 250,
                    p.y - 105,
                    500,
                    210,
                    null_mut(),
                    null_mut(),
                    h,
                    null(),
                );
                if hwnd.is_null() {
                    return Err("test window unavailable".into());
                }
                ShowWindow(hwnd, SW_SHOWNORMAL);
                SetForegroundWindow(hwnd);
                SetFocus(hwnd);
                UpdateWindow(hwnd);
                Ok(Self(hwnd))
            }
        }
        fn pump(&self) -> Result<(), String> {
            unsafe {
                let mut m = MSG::default();
                while PeekMessageW(&mut m, null_mut(), 0, 0, PM_REMOVE) != 0 {
                    TranslateMessage(&m);
                    DispatchMessageW(&m);
                }
            }
            if BAD.load(SeqCst) != 0 {
                return Err("unexpected user input, stopping".into());
            }
            Ok(())
        }
        fn pixel(&self) -> Result<u32, String> {
            unsafe {
                let mut r = RECT::default();
                if GetForegroundWindow() != self.0 || GetClientRect(self.0, &mut r) == 0 {
                    return Err("focus lost".into());
                }
                let dc = GetDC(self.0);
                if dc.is_null() {
                    return Err("test window DC unavailable".into());
                }
                let color = GetPixel(dc, r.right / 2, r.bottom / 3);
                ReleaseDC(self.0, dc);
                Ok(color)
            }
        }
    }
    fn birth() -> Result<String, String> {
        let mut tm = [FILETIME::default(); 4];
        let p = tm.as_mut_ptr();
        if unsafe { GetProcessTimes(GetCurrentProcess(), p, p.add(1), p.add(2), p.add(3)) } == 0 {
            return Err("birth".into());
        }
        Ok(format!(
            "{:08x}{:08x}",
            tm[0].dwHighDateTime, tm[0].dwLowDateTime
        ))
    }
    pub fn test() -> Result<(), String> {
        let args = env::args().skip(1).collect::<Vec<_>>();
        if args.len() != 2
            || !matches!(
                args[1].as_str(),
                "--exercise" | "--focus-loss" | "--ui-stall"
            )
        {
            return Err("supply chip serial and --focus-loss, --ui-stall or --exercise".into());
        }
        let actions = [
            Action::Key {
                key: "Space".into(),
                hold: 60,
            },
            Action::Click {
                button: "left".into(),
                hold: 55,
            },
        ];
        let pad = Pad::new()?;
        let w = Worker::launch(
            Permit {
                hwnd: pad.0 as usize,
                pid: std::process::id(),
                birth: birth()?,
                serial: args[0].clone(),
                actions: actions.to_vec(),
                limit: 2,
            },
            || true,
        )?;
        let begin = Instant::now();
        loop {
            pad.pump()?;
            let status = w.poll()?;
            if status.stopped {
                return Err(status.message);
            }
            if status.ready {
                break;
            }
            if begin.elapsed() > Duration::from_secs(12) {
                return Err("focus timed out".into());
            }
            thread::sleep(Duration::from_millis(5));
        }
        let until = Instant::now() + Duration::from_millis(600);
        while Instant::now() < until {
            pad.pump()?;
            let s = w.poll()?;
            if !s.ready {
                return Err(s.message);
            }
            if COUNT.load(SeqCst) != 0 {
                return Err("unexpected input while idle".into());
            }
            thread::sleep(Duration::from_millis(5));
        }
        if args[1] != "--exercise" {
            let t = Instant::now();
            if args[1] == "--focus-loss" {
                unsafe {
                    ShowWindow(pad.0, SW_HIDE);
                }
            }
            while !w.stopped() && t.elapsed() < Duration::from_secs(2) {
                pad.pump()?;
                if args[1] == "--focus-loss" {
                    w.poll()?;
                }
                thread::sleep(Duration::from_millis(5));
            }
            let s = w.poll()?;
            println!(
                "mode={} delay_ms={} status={:?} events={}",
                args[1],
                t.elapsed().as_millis(),
                s,
                COUNT.load(SeqCst)
            );
            if !s.stopped || s.sent != 0 || COUNT.load(SeqCst) != 0 {
                return Err("failed to disarm".into());
            }
            return Ok(());
        }
        for (i, action) in actions.iter().enumerate() {
            pad.pump()?;
            if COUNT.load(SeqCst) != 2 * i || pad.pixel()? != COLORS[i] {
                return Err("expected test state missing".into());
            }
            let mut point = POINT::default();
            if unsafe { GetCursorPos(&mut point) == 0 || WindowFromPoint(point) != pad.0 } {
                return Err("cursor is not in the test pad".into());
            }
            let t = Instant::now();
            let reply = w.submit(action.clone())?;
            let mut ack = None;
            let mut down = None;
            let mut up = None;
            while t.elapsed() < Duration::from_millis(480) {
                pad.pump()?;
                let s = w.poll()?;
                if s.stopped {
                    return Err(s.message);
                }
                let n = COUNT.load(SeqCst);
                if down.is_none() && n > i * 2 {
                    down = Some(t.elapsed())
                }
                if up.is_none() && n >= i * 2 + 2 {
                    up = Some(t.elapsed())
                }
                if let Ok(r) = reply.try_recv() {
                    ack = Some((r?, t.elapsed()));
                }
                if ack.is_some() && up.is_some() {
                    break;
                }
                thread::sleep(Duration::from_millis(1));
            }
            let (seq, delay) = ack.ok_or("no ack")?;
            let down = down.ok_or("no down event")?;
            let up = up.ok_or("no up event")?;
            if usize::from(seq) != i + 1
                || COUNT.load(SeqCst) != 2 * i + 2
                || pad.pixel()? != COLORS[i + 1]
            {
                return Err("actual visual result differs".into());
            }
            println!(
                "verified {:?} down={:?} up={:?} ack={:?} visible_result={:06x}",
                action,
                down,
                up,
                delay,
                COLORS[i + 1]
            );
        }
        w.stop();
        pad.pump()?;
        if unsafe {
            GetAsyncKeyState(i32::from(VK_SPACE)) < 0 || GetAsyncKeyState(i32::from(VK_LBUTTON)) < 0
        } {
            return Err("still held".into());
        }
        println!(
            "PASS: two bounded actions, four input events, two visible results and no keys held"
        );
        Ok(())
    }
}
