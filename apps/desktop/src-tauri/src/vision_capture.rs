//! Window capture is a desktop capability. Never register these commands on the HTTP server.
#[path = "vision_pico.rs"]
pub(crate) mod pico;
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewWindow};
use windows_capture::{
    capture::{Context, GraphicsCaptureApiHandler},
    encoder::{
        AudioSettingsBuilder, ContainerSettingsBuilder, ImageEncoder, ImageEncoderPixelFormat,
        ImageFormat, VideoEncoder, VideoSettingsBuilder, VideoSettingsSubType,
    },
    frame::Frame,
    graphics_capture_api::InternalCaptureControl,
    settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    },
    window::Window,
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, FILETIME, POINT},
    Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTONULL},
    System::Threading::{
        GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    },
    UI::WindowsAndMessaging::IsIconic,
};

fn local(window: &WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|_| "无法验证来源")?;
    let origin = (url.scheme(), url.host_str(), url.port());
    let bundled = matches!(
        origin,
        ("https" | "http", Some("tauri.localhost"), None) | ("tauri", Some("localhost"), None)
    );
    let dev = cfg!(debug_assertions)
        && matches!(
            origin,
            ("http", Some("localhost" | "127.0.0.1"), Some(1420))
        );
    if window.label() != "main" || !(bundled || dev) {
        return Err("仅允许本机主窗口使用采集".into());
    }
    Ok(())
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub(crate) struct Target {
    hwnd: String,
    pid: u32,
    birth: String,
    path: String,
    title: String,
}

fn process(pid: u32) -> Option<(String, String)> {
    if pid == 0 || pid == std::process::id() {
        return None;
    }
    let mut path = vec![0u16; 32768];
    let mut len = path.len() as u32;
    let (mut birth, mut exit, mut kernel, mut user) = (
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
        FILETIME::default(),
    );
    // Query only public metadata. Close the handle on both success and failure.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let ok = QueryFullProcessImageNameW(handle, 0, path.as_mut_ptr(), &mut len) != 0
            && GetProcessTimes(handle, &mut birth, &mut exit, &mut kernel, &mut user) != 0;
        CloseHandle(handle);
        if !ok {
            return None;
        }
    }
    Some((
        String::from_utf16(&path[..len as usize]).ok()?,
        format!("{:08x}{:08x}", birth.dwHighDateTime, birth.dwLowDateTime),
    ))
}

fn visible(win: &Window) -> bool {
    if !win.is_valid() || unsafe { IsIconic(win.as_raw_hwnd()) != 0 } {
        return false;
    }
    let Ok(r) = win.rect() else { return false };
    usable_area(r.left, r.top, r.right, r.bottom, |x, y| {
        !unsafe { MonitorFromPoint(POINT { x, y }, MONITOR_DEFAULTTONULL) }.is_null()
    })
}

// DWM can deliver apparently valid frames with the offscreen part painted black.
// Allow thin invisible resize borders, including windows spanning two displays.
fn usable_area(
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
    on_screen: impl Fn(i32, i32) -> bool,
) -> bool {
    let w = right.saturating_sub(left);
    let h = bottom.saturating_sub(top);
    if w < 32 || h < 32 {
        return false;
    }
    let dx = 12.min(w / 12);
    let dy = 12.min(h / 12);
    [left + dx, right - 1 - dx]
        .iter()
        .all(|&x| [top + dy, bottom - 1 - dy].iter().all(|&y| on_screen(x, y)))
        && on_screen(left + w / 2, top + h / 2)
}
fn windows() -> Result<Vec<Target>, String> {
    Ok(Window::enumerate()
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter_map(|win| {
            if !visible(&win) {
                return None;
            }
            let title = win.title().ok()?;
            if title.trim().is_empty() {
                return None;
            }
            let pid = win.process_id().ok()?;
            let (path, birth) = process(pid)?;
            Some(Target {
                hwnd: (win.as_raw_hwnd() as usize).to_string(),
                pid,
                birth,
                path,
                title,
            })
        })
        .collect())
}

impl Target {
    fn same(&self, other: &Self) -> bool {
        self.hwnd == other.hwnd
            && self.pid == other.pid
            && self.birth == other.birth
            && self.path == other.path
    }
    fn checked(&self) -> Option<Window> {
        let win = Window::from_raw_hwnd(self.hwnd.parse::<usize>().ok()? as _);
        if !visible(&win) || win.process_id().ok()? != self.pid {
            return None;
        }
        let (path, birth) = process(self.pid)?;
        (path == self.path && birth == self.birth).then_some(win)
    }
}

#[tauri::command]
pub(crate) async fn vision_windows(window: WebviewWindow) -> Result<Vec<Target>, String> {
    local(&window)?;
    tauri::async_runtime::spawn_blocking(windows)
        .await
        .map_err(|_| "枚举窗口失败")?
}

#[tauri::command]
pub(crate) async fn vision_choose_program(window: WebviewWindow) -> Result<Option<String>, String> {
    local(&window)?;
    Ok(rfd::AsyncFileDialog::new()
        .add_filter("应用程序", &["exe"])
        .pick_file()
        .await
        .map(|f| f.path().to_string_lossy().to_string()))
}

#[derive(Deserialize, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Source {
    Window { target: Target },
    Program { path: String },
}
impl Source {
    fn select(&self, list: Vec<Target>) -> Result<Option<Target>, String> {
        match self {
            Self::Window { target } => list
                .into_iter()
                .find(|v| v.same(target))
                .map(Some)
                .ok_or_else(|| "所选窗口已关闭或进程已更换".into()),
            Self::Program { path } => {
                let mut matches = list
                    .into_iter()
                    .filter(|v| v.path.eq_ignore_ascii_case(path));
                let first = matches.next();
                if matches.next().is_some() {
                    return Err("该程序有多个窗口，请手动指定窗口".into());
                }
                Ok(first)
            }
        }
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Options {
    source: Source,
    video_fps: u32,
    preview_hz: u32,
    #[serde(default)]
    local_pico: bool,
}
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    phase: &'static str,
    error: Option<String>,
    files: Vec<PathBuf>,
    pid: Option<u32>,
    frames: u64,
    previews: u64,
    skipped: u64,
}
struct State {
    status: Status,
    heartbeat: Instant,
    latest: Option<(Instant, Vec<u8>)>,
    evidence: pico::Evidence,
    frame_size: (u32, u32),
    requested: bool,
    paused: bool,
    segment: u32,
}

impl State {
    fn poll(&mut self, paused: bool) -> Status {
        self.heartbeat = Instant::now();
        if self.status.phase == "opening" {
            self.status.phase = "waiting";
        }
        if paused && !self.paused {
            self.latest = None;
            self.evidence = pico::Evidence::default();
            self.requested = false;
            self.segment += 1;
        }
        self.paused = paused;
        self.status.clone()
    }
}
struct Session {
    id: String,
    opts: Options,
    dir: PathBuf,
    stop: AtomicBool,
    state: Mutex<State>,
    frame_ready: tokio::sync::Notify,
}
static ACTIVE: Mutex<Option<Arc<Session>>> = Mutex::new(None);
type Failure = Box<dyn std::error::Error + Send + Sync>;

struct Stream {
    session: Arc<Session>,
    jpeg: ImageEncoder,
    scratch: Vec<u8>,
    encoder: Option<VideoEncoder>,
    segment: u32,
    size: (u32, u32),
    video_at: Instant,
    preview_at: Instant,
}

// Keep cadence across small scheduling jitter without replaying missed ticks.
fn deadline(previous: Instant, now: Instant, hz: u32) -> Instant {
    let interval = Duration::from_secs_f64(1. / f64::from(hz));
    let next = previous + interval;
    if next <= now {
        now + interval
    } else {
        next
    }
}

impl GraphicsCaptureApiHandler for Stream {
    type Flags = Arc<Session>;
    type Error = Failure;
    fn new(ctx: Context<Self::Flags>) -> Result<Self, Failure> {
        Ok(Self {
            session: ctx.flags,
            jpeg: ImageEncoder::new(ImageFormat::Jpeg, ImageEncoderPixelFormat::Bgra8)?,
            scratch: Vec::new(),
            encoder: None,
            segment: 0,
            size: (0, 0),
            video_at: Instant::now(),
            preview_at: Instant::now(),
        })
    }
    fn on_frame_arrived(
        &mut self,
        frame: &mut Frame,
        control: InternalCaptureControl,
    ) -> Result<(), Failure> {
        let s = &self.session;
        if s.stop.load(Ordering::Acquire) {
            control.stop();
            return Ok(());
        }
        let now = Instant::now();
        let video = s.opts.video_fps != 0 && now >= self.video_at;
        let preview = now >= self.preview_at;
        if !video && !preview {
            return Ok(());
        }
        let segment = {
            let state = s.state.lock().unwrap();
            if state.paused || state.heartbeat.elapsed() > Duration::from_secs(5) {
                return Ok(());
            }
            state.segment
        };
        let (w, h) = (frame.width(), frame.height());
        if !(32..=4096).contains(&w) || !(32..=4096).contains(&h) || w * h > 4096 * 2160 {
            return Err("采集窗口尺寸超出范围".into());
        }
        if video {
            if self.segment != segment {
                if let Some(old) = self.encoder.take() {
                    old.finish()?
                }
                self.segment = segment;
            }
            if self.encoder.is_none() {
                let file = s.dir.join(format!("{}-{segment}.mp4", s.id));
                self.encoder = Some(VideoEncoder::new(
                    VideoSettingsBuilder::new(w.next_multiple_of(2), h.next_multiple_of(2))
                        .sub_type(VideoSettingsSubType::H264)
                        .bitrate(6_000_000)
                        .frame_rate(s.opts.video_fps),
                    AudioSettingsBuilder::default().disabled(true),
                    ContainerSettingsBuilder::default(),
                    &file,
                )?);
                self.size = (w, h);
                s.state.lock().unwrap().status.files.push(file);
            }
            if self.size != (w, h) {
                return Err("窗口尺寸已改变，录像结束".into());
            }
            self.video_at = deadline(self.video_at, now, s.opts.video_fps);
            self.encoder.as_mut().unwrap().send_frame(frame)?;
            s.state.lock().unwrap().status.frames += 1;
        }
        if preview {
            self.preview_at = deadline(self.preview_at, now, s.opts.preview_hz);
            // Local control requests the next native presentation. Never keep a
            // poll-period-old frame waiting while the detector is busy.
            {
                let mut st = s.state.lock().unwrap();
                if st.latest.is_some() || (s.opts.local_pico && !st.requested) {
                    st.status.skipped += 1;
                    return Ok(());
                }
            }
            let buffer = frame.buffer()?;
            let bytes = self
                .jpeg
                .encode(buffer.as_nopadding_buffer(&mut self.scratch), w, h)?;
            let mut st = s.state.lock().unwrap();
            if s.opts.local_pico && (!st.requested || now < st.heartbeat) {
                st.status.skipped += 1;
                return Ok(());
            }
            if !st.paused && st.segment == segment && !s.stop.load(Ordering::Acquire) {
                st.latest = Some((now, bytes));
                st.frame_size = (w, h);
                st.status.previews += 1;
                if s.opts.local_pico {
                    st.requested = false;
                    s.frame_ready.notify_one();
                }
            }
        }
        Ok(())
    }
    fn on_closed(&mut self) -> Result<(), Failure> {
        self.session.stop.store(true, Ordering::Release);
        Ok(())
    }
}

fn run(s: Arc<Session>) -> Result<(), Failure> {
    let start = Instant::now();
    let live = || {
        !s.stop.load(Ordering::Acquire)
            && s.state.lock().unwrap().heartbeat.elapsed() < Duration::from_secs(5)
    };
    let target = loop {
        if !live() {
            return Ok(());
        }
        // A native consent dialog can outlive the page that opened it.
        // Wait for the first poll with the returned session id before reading any pixels.
        if s.state.lock().unwrap().status.phase == "opening" {
            thread::sleep(Duration::from_millis(50));
            continue;
        }
        if start.elapsed() > Duration::from_secs(900) {
            return Err("等待程序启动已超时".into());
        }
        if let Some(t) = s.opts.source.select(windows()?)? {
            break t;
        }
        thread::sleep(Duration::from_millis(1000));
    };
    let win = target.checked().ok_or("所选窗口已失效")?;
    if !live() {
        return Ok(());
    }
    let control = Stream::start_free_threaded(Settings::new(
        win,
        CursorCaptureSettings::Default,
        DrawBorderSettings::Default,
        SecondaryWindowSettings::Default,
        MinimumUpdateIntervalSettings::Default,
        DirtyRegionSettings::Default,
        ColorFormat::Bgra8,
        s.clone(),
    ))?;
    let callback = control.callback();
    {
        let mut state = s.state.lock().unwrap();
        state.status.pid = Some(target.pid);
        state.status.phase = "recording";
    }
    let started = Instant::now();
    let mut last_frame = started;
    let mut seen = 0;
    let mut reason = None;
    while live() && !control.is_finished() {
        if target.checked().is_none() {
            break;
        }
        if started.elapsed() > Duration::from_secs(1800) {
            reason = Some("已到单次采集 30 分钟上限");
            break;
        }
        {
            let st = s.state.lock().unwrap();
            let count = st.status.previews + st.status.skipped;
            if count != seen || st.paused {
                last_frame = Instant::now();
                seen = count
            }
        }
        if last_frame.elapsed() > Duration::from_secs(12) {
            reason = Some("窗口长时间无新画面");
            break;
        }
        thread::sleep(Duration::from_millis(250));
    }
    s.stop.store(true, Ordering::Release);
    let stopped = control.stop();
    if let Some(encoder) = callback.lock().encoder.take() {
        encoder.finish()?
    }
    stopped?;
    if let Some(error) = reason {
        return Err(error.into());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn vision_capture_start(
    window: WebviewWindow,
    options: Options,
) -> Result<String, String> {
    local(&window)?;
    if pico::testing() { return Err("请先结束键鼠实测再开始采集".into()); }
    if options.local_pico
        && (options.video_fps != 0 || !matches!(&options.source, Source::Window { .. }))
    {
        return Err("本机 Pico 只接受明确选择的实时窗口，禁止录像或自动跟随".into());
    }
    let max_hz = if options.local_pico { 30 } else { 5 };
    if !matches!(options.video_fps, 0 | 15 | 30) || !(1..=max_hz).contains(&options.preview_hz) {
        return Err("无效帧率".into());
    }
    let description = match &options.source {
        Source::Program { path } => {
            if !Path::new(path).is_absolute()
                || !path.to_ascii_lowercase().ends_with(".exe")
                || path.chars().any(char::is_control)
            {
                return Err("请选择应用程序".into());
            }
            format!("等待此程序的唯一窗口，出现后自动开始一次（最长等待 15 分钟）\n{path}")
        }
        Source::Window { target } => {
            let item = options
                .source
                .select(vision_windows(window.clone()).await?)?
                .ok_or("窗口失效")?;
            format!("{}（PID {}）\n{}", item.title, target.pid, item.path)
        }
    };
    let dir = window
        .path()
        .video_dir()
        .or_else(|_| window.path().app_local_data_dir())
        .map_err(|e| e.to_string())?
        .join("Meridian Vision");
    let purpose = if options.local_pico {
        "为本机 Pico 提供实时识别画面，不录制视频。此处仅授权采集，操作需要另行授权"
    } else if options.video_fps > 0 {
        "保存无声录像并提供预览帧"
    } else {
        "提供预览帧"
    };
    let answer = rfd::AsyncMessageDialog::new()
        .set_title("授权采集一个窗口")
        .set_description(format!(
            "{description}\n\n{purpose}。抽帧可进入所选项目。请避免登录、聊天等敏感画面。"
        ))
        .set_buttons(rfd::MessageButtons::YesNo)
        .show()
        .await;
    if answer != rfd::MessageDialogResult::Yes {
        return Err("已取消采集".into());
    }
    local(&window)?;
    if options.video_fps > 0 {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?
    }
    let mut active = ACTIVE.lock().unwrap();
    if pico::testing() { return Err("请先结束键鼠实测再开始采集".into()); }
    if active
        .as_ref()
        .is_some_and(|s| s.state.lock().unwrap().status.phase != "ended")
    {
        return Err("已有采集会话".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    let session = Arc::new(Session {
        id: id.clone(),
        frame_ready: tokio::sync::Notify::new(),
        opts: options,
        dir,
        stop: AtomicBool::new(false),
        state: Mutex::new(State {
            status: Status {
                phase: "opening",
                ..Default::default()
            },
            heartbeat: Instant::now(),
            paused: false,
            segment: 1,
            latest: None,
            evidence: pico::Evidence::default(),
            frame_size: (0, 0),
            requested: false,
        }),
    });
    let s = session.clone();
    thread::Builder::new()
        .name("vision-capture".into())
        .spawn(move || {
            let error = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(s.clone())))
                .map_or_else(
                    |_| Some("采集线程异常退出".to_string()),
                    |r| r.err().map(|e| e.to_string()),
                );
            s.stop.store(true, Ordering::Release);
            let mut state = s.state.lock().unwrap();
            state.latest = None;
            state.status.phase = "ended";
            state.status.error = error;
        })
        .map_err(|e| e.to_string())?;
    *active = Some(session);
    Ok(id)
}

fn session(window: &WebviewWindow, id: &str) -> Result<Arc<Session>, String> {
    local(window)?;
    ACTIVE
        .lock()
        .unwrap()
        .as_ref()
        .filter(|s| s.id == id)
        .cloned()
        .ok_or_else(|| "采集会话已失效".into())
}
#[tauri::command]
pub(crate) fn vision_capture_poll(
    window: WebviewWindow,
    id: String,
    paused: bool,
) -> Result<Status, String> {
    let s = session(&window, &id)?;
    if window.is_minimized().unwrap_or(true) || !window.is_visible().unwrap_or(false) {
        s.stop.store(true, Ordering::Release)
    }
    let mut state = s.state.lock().unwrap();
    Ok(state.poll(paused))
}
#[tauri::command]
pub(crate) fn vision_capture_frame(
    window: WebviewWindow,
    id: String,
) -> Result<tauri::ipc::Response, String> {
    let s = session(&window, &id)?;
    let mut state = s.state.lock().unwrap();
    let frame = state.latest.take().filter(|(at, _)| {
        !s.stop.load(Ordering::Acquire) && at.elapsed() <= Duration::from_millis(1500)
    });
    Ok(tauri::ipc::Response::new(
        frame.map(|(_, bytes)| bytes).unwrap_or_default(),
    ))
}
#[tauri::command]
pub(crate) async fn vision_capture_stop(
    window: WebviewWindow,
    id: String,
) -> Result<Status, String> {
    let s = session(&window, &id)?;
    s.stop.store(true, Ordering::Release);
    tauri::async_runtime::spawn_blocking(move || wait_for_close(&s))
        .await
        .map_err(|_| "等待采集退出失败")?
}

fn wait_for_close(s: &Session) -> Result<Status, String> {
    for _ in 0..200 {
        let status = s.state.lock().unwrap().status.clone();
        if status.phase == "ended" {
            return Ok(status);
        }
        thread::sleep(Duration::from_millis(50));
    }
    Err("录像仍在封装，请稍候检查视频目录".to_string())
}

// The WebView may disappear before its pagehide command reaches Rust.
pub(crate) fn shutdown() {
    pico::shutdown();
    let active = ACTIVE.lock().unwrap().take();
    if let Some(s) = active {
        s.stop.store(true, Ordering::Release);
        let _ = wait_for_close(&s);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // Explicit opt-in only. Never enumerate, open or capture any existing surface.
    #[test]
    #[ignore = "requires an interactive Windows session with Graphics Capture"]
    fn synthetic_window_recording() {
        synthetic_window(false)
    }
    #[test]
    #[ignore = "requires an interactive Windows session with Graphics Capture"]
    fn synthetic_pico_uses_fresh_frames_without_recording() {
        synthetic_window(true)
    }
    fn synthetic_window(local_pico: bool) {
        use windows_sys::Win32::Graphics::Gdi::{
            RedrawWindow, RDW_ERASE, RDW_INVALIDATE, RDW_UPDATENOW,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, DispatchMessageW, PeekMessageW, SetWindowPos,
            SetWindowTextW, HWND_BOTTOM, MSG, PM_REMOVE, SWP_NOACTIVATE, SWP_SHOWWINDOW,
            WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
        };
        let retain = std::env::var_os("MERIDIAN_SYNTHETIC_CAPTURE_DIR").map(PathBuf::from);
        let dir = retain.clone().unwrap_or_else(std::env::temp_dir);
        let s = Arc::new(Session {
            id: uuid::Uuid::new_v4().to_string(),
            frame_ready: tokio::sync::Notify::new(),
            dir,
            opts: Options {
                source: Source::Window { target: item() },
                video_fps: if local_pico { 0 } else { 15 },
                preview_hz: if local_pico { 12 } else { 3 },
                local_pico,
            },
            stop: AtomicBool::new(false),
            state: Mutex::new(State {
                status: Status::default(),
                heartbeat: Instant::now(),
                latest: None,
                evidence: pico::Evidence::default(),
                frame_size: (0, 0),
                requested: false,
                paused: false,
                segment: 1,
            }),
        });
        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                class.as_ptr(),
                class.as_ptr(),
                WS_POPUP,
                16,
                16,
                384,
                216,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        assert!(!hwnd.is_null());
        unsafe {
            assert_ne!(
                SetWindowPos(
                    hwnd,
                    HWND_BOTTOM,
                    16,
                    16,
                    384,
                    216,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW
                ),
                0
            );
        }
        let control = Stream::start_free_threaded(Settings::new(
            Window::from_raw_hwnd(hwnd),
            CursorCaptureSettings::Default,
            DrawBorderSettings::Default,
            SecondaryWindowSettings::Default,
            MinimumUpdateIntervalSettings::Default,
            DirtyRegionSettings::Default,
            ColorFormat::Bgra8,
            s.clone(),
        ))
        .unwrap();
        let callback = control.callback();
        let mut jpeg_count = 0;
        let mut msg = MSG::default();
        let start = Instant::now();
        let reader = local_pico.then(|| {
            let source = s.clone();
            thread::spawn(move || {
                tokio::runtime::Builder::new_current_thread()
                    .enable_time()
                    .build()
                    .unwrap()
                    .block_on(async {
                        let mut last = 0;
                        let mut received = 0;
                        while start.elapsed() < Duration::from_secs(5) && received < 12 {
                            let bytes = pico::next_frame(&source).await.unwrap();
                            if bytes.is_empty() {
                                continue;
                            }
                            let number = u64::from_le_bytes(bytes[..8].try_into().unwrap());
                            assert!(number > last);
                            assert!(bytes[12..].starts_with(&[0xff, 0xd8]));
                            last = number;
                            received += 1;
                            tokio::time::sleep(Duration::from_millis(120)).await;
                        }
                        received
                    })
            })
        });
        let mut first = None;
        for n in 0..700 {
            if first.is_some_and(|t: Instant| t.elapsed() > Duration::from_secs(7)) {
                break;
            }
            if control.is_finished() {
                break;
            }
            let title: Vec<u16> = format!("Synthetic test frame {n}\0")
                .encode_utf16()
                .collect();
            unsafe {
                SetWindowTextW(hwnd, title.as_ptr());
                RedrawWindow(
                    hwnd,
                    std::ptr::null(),
                    std::ptr::null_mut(),
                    RDW_INVALIDATE | RDW_UPDATENOW | RDW_ERASE,
                );
                while PeekMessageW(&mut msg, hwnd, 0, 0, PM_REMOVE) != 0 {
                    DispatchMessageW(&msg);
                }
            }
            thread::sleep(Duration::from_millis(35));
            if let Some(reader) = &reader {
                if reader.is_finished() {
                    break;
                }
                continue;
            }
            let mut st = s.state.lock().unwrap();
            let ms = first.map_or(0, |t| t.elapsed().as_millis());
            st.poll((3000..3600).contains(&ms));
            // Simulate an inference consumer that stalls for over two preview periods.
            if (1000..2100).contains(&ms) {
                continue;
            }
            if let Some((_, bytes)) = st.latest.take() {
                if first.is_none() {
                    first = Some(Instant::now());
                    eprintln!("First JPEG in {:?}", start.elapsed());
                }
                assert!(bytes.starts_with(&[255, 216]));
                jpeg_count += 1;
            }
        }
        let elapsed = start.elapsed();
        s.stop.store(true, Ordering::Release);
        let result = control.stop();
        unsafe {
            DestroyWindow(hwnd);
        }
        result.unwrap();
        if let Some(reader) = reader {
            let count = reader.join().unwrap();
            let st = s.state.lock().unwrap();
            assert!(count >= 3);
            assert!(st.status.files.is_empty());
            assert_eq!(st.status.frames, 0);
            assert_eq!(st.status.previews, count);
            assert!(st.status.skipped > 0);
            return;
        }
        callback
            .lock()
            .encoder
            .take()
            .expect("no frame")
            .finish()
            .unwrap();
        let st = s.state.lock().unwrap();
        assert_eq!(st.status.files.len(), 2);
        let mut total = 0;
        for file in &st.status.files {
            let bytes = std::fs::read(file).unwrap();
            total += bytes.len();
            if retain.is_none() {
                std::fs::remove_file(file).unwrap();
            }
            assert!(
                bytes.windows(4).any(|s| s == b"ftyp") && bytes.windows(4).any(|s| s == b"moov")
            );
        }
        assert!(st.status.skipped > 0);
        eprintln!(
            "Synthetic window {:?}, {} JPEGs, {} video frames, {} MP4 bytes",
            elapsed, jpeg_count, st.status.frames, total
        );
        assert!(jpeg_count >= 2 && st.status.frames > jpeg_count);
    }
    fn item() -> Target {
        Target {
            hwnd: "3120".into(),
            pid: 100,
            birth: "999".into(),
            path: r"D:\test\game.exe".into(),
            title: "Test".into(),
        }
    }
    #[test]
    fn no_pid_or_hwnd_reuse() {
        let selection = Source::Window { target: item() };
        for change in [
            Target { pid: 101, ..item() },
            Target {
                birth: "777".into(),
                ..item()
            },
            Target {
                hwnd: "222".into(),
                ..item()
            },
            Target {
                path: r"D:\game.exe".into(),
                ..item()
            },
        ] {
            assert!(selection.select(vec![change]).is_err());
        }
        assert!(selection
            .select(vec![Target {
                title: "changed".into(),
                ..item()
            }])
            .unwrap()
            .is_some());
    }
    #[test]
    fn wait_for_one_explicit_program() {
        let selection = Source::Program {
            path: r"d:\test\GAME.EXE".into(),
        };
        assert!(selection
            .select(vec![Target {
                path: r"D:\other\game.exe".into(),
                ..item()
            }])
            .unwrap()
            .is_none());
        assert!(selection.select(vec![item(), item()]).is_err());
        assert!(selection.select(vec![item()]).unwrap().is_some());
        assert!(process(std::process::id()).is_none());
    }
    #[test]
    fn rejects_clipped_surfaces_without_rejecting_maximized_or_secondary_windows() {
        let display = |x, y| (-1920..1920).contains(&x) && (0..1080).contains(&y);
        assert!(usable_area(-8, -8, 1928, 1088, display));
        assert!(usable_area(-1900, 0, -400, 1000, display));
        assert!(!usable_area(1919, 0, 2559, 360, display));
        assert!(!usable_area(20, 0, 21, 8, display));
    }
}
