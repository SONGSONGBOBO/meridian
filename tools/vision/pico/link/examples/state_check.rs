//! Protected Win32 acceptance harness for V3 held-state behavior.
//! No input is produced without an explicit `--exercise <scenario>` invocation.
#[cfg(not(windows))]
fn main() {
    eprintln!("state_check is available only on Windows");
}

#[cfg(windows)]
fn main() {
    std::process::exit(win::entry());
}

#[cfg(windows)]
#[path = "state_check/model.rs"]
mod model;

#[cfg(windows)]
mod win {
    use super::model::*;
    use meridian_pico_link::{
        run::{Permit, State as WorkerState, Worker},
        Action, V3_LIMITS,
    };
    use serde::Serialize;
    use std::{
        collections::BTreeSet,
        env,
        ffi::c_void,
        io::{self, Write},
        mem::size_of,
        ptr::{null, null_mut},
        sync::{
            atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering},
            mpsc::{Receiver, TryRecvError},
            Arc, Mutex,
        },
        thread,
        time::{Duration, Instant, SystemTime, UNIX_EPOCH},
    };
    use windows_sys::{
        core::w,
        Win32::{
            Foundation::{FILETIME, HMODULE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
            Graphics::Gdi::{
                BeginPaint, ClientToScreen, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint,
                FillRect, GetMonitorInfoW, GetStockObject, MonitorFromPoint, SelectObject,
                SetBkMode, SetTextColor, UpdateWindow, DEFAULT_GUI_FONT, DT_CENTER, DT_NOPREFIX,
                DT_VCENTER, DT_WORDBREAK, MONITORINFO, MONITOR_DEFAULTTONEAREST, PAINTSTRUCT,
                TRANSPARENT,
            },
            System::{
                LibraryLoader::GetModuleHandleW,
                Threading::{GetCurrentProcess, GetCurrentProcessId, GetProcessTimes},
            },
            UI::{
                HiDpi::{SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2},
                Input::Ime::ImmGetVirtualKey,
                Input::KeyboardAndMouse::{
                    GetAsyncKeyState, VK_ESCAPE, VK_LBUTTON, VK_MBUTTON, VK_PROCESSKEY, VK_RBUTTON,
                    VK_XBUTTON1, VK_XBUTTON2,
                },
                WindowsAndMessaging::*,
            },
        },
    };

    const PRIMARY_TAG: isize = 0x5354_0101;
    const SECONDARY_TAG: isize = 0x5354_0102;
    const PRIMARY_CLASS: *const u16 = w!("MeridianPicoStateCheckPadV1");
    const EVENT_SCAN_MS: u64 = 10;
    const POINTER_EDGE_MARGIN: i32 = 6;
    const CLEANUP_TIMEOUT_MS: u64 = 1_500;
    const EXPLICIT_RELEASE_LIMIT_MS: u64 = 650;
    const STOP_RELEASE_LIMIT_MS: u64 = 650;
    const BLUR_FOREGROUND_LIMIT_MS: u64 = 600;
    const BLUR_RELEASE_LIMIT_MS: u64 = 800;
    const ACTION_MESSAGE_GRACE_MS: u64 = 180;
    const ACTION_TIMEOUT_MS: u64 = 4_500;

    static RECORDING: AtomicBool = AtomicBool::new(false);
    static ARMED: AtomicBool = AtomicBool::new(false);
    static CLOSING: AtomicBool = AtomicBool::new(false);
    static EMERGENCY: AtomicBool = AtomicBool::new(false);
    static CLOSE_REQUESTED: AtomicBool = AtomicBool::new(false);
    static PRIMARY_FOCUS_LOST: AtomicBool = AtomicBool::new(false);
    static INTRUSION: AtomicBool = AtomicBool::new(false);
    static PRIMARY_HWND: AtomicUsize = AtomicUsize::new(0);
    static SECONDARY_HWND: AtomicUsize = AtomicUsize::new(0);
    static IME_OVERRIDE_ACTIVE: AtomicBool = AtomicBool::new(false);
    static IME_OVERRIDE_VK: AtomicU32 = AtomicU32::new(0);
    static EVENTS: Mutex<Vec<RawMessage>> = Mutex::new(Vec::new());

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum WindowRole {
        Primary,
        Secondary,
    }

    impl WindowRole {
        fn as_str(self) -> &'static str {
            match self {
                Self::Primary => "primary",
                Self::Secondary => "secondary",
            }
        }

        fn tag(self) -> isize {
            match self {
                Self::Primary => PRIMARY_TAG,
                Self::Secondary => SECONDARY_TAG,
            }
        }
    }

    #[derive(Clone, Debug)]
    struct RawMessage {
        role: WindowRole,
        hwnd: usize,
        msg: u32,
        w: usize,
        l: isize,
        at: Instant,
        native_ms: u32,
        ime_virtual_key: Option<u16>,
    }

    #[derive(Clone, Debug)]
    struct Invocation {
        serial: String,
        scenario: Scenario,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    struct RectPx {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    impl RectPx {
        fn width(self) -> i32 {
            self.right - self.left
        }

        fn height(self) -> i32 {
            self.bottom - self.top
        }

        fn contains(self, point: [i32; 2]) -> bool {
            point[0] >= self.left
                && point[0] < self.right
                && point[1] >= self.top
                && point[1] < self.bottom
        }

        fn contains_with_margin(self, point: [i32; 2], margin: i32) -> bool {
            point[0] >= self.left + margin
                && point[0] < self.right - margin
                && point[1] >= self.top + margin
                && point[1] < self.bottom - margin
        }
    }

    #[derive(Clone, Copy, Debug)]
    struct Baseline {
        cursor: [i32; 2],
        client: RectPx,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    struct ProcessBirth {
        high: u32,
        low: u32,
    }

    impl ProcessBirth {
        fn text(self) -> String {
            format!("{:08x}{:08x}", self.high, self.low)
        }
    }

    #[derive(Clone, Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct IdentityRecord {
        pid: u32,
        birth: String,
        primary_hwnd: String,
        secondary_hwnd: String,
        primary_thread_id: u32,
        secondary_thread_id: u32,
        baseline_cursor: [i32; 2],
        primary_client: [i32; 4],
        secondary_rect: [i32; 4],
    }

    #[derive(Clone, Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct PlanRecord {
        scenario: String,
        description: String,
        trigger: Trigger,
        trigger_ms: Option<u64>,
        action_limit: u8,
        step_count: usize,
        worker_duration_ms: u64,
        overall_timeout_ms: u64,
        target_hold_ms: Option<u64>,
        minimum_hold_ms: u64,
        renewal_required_until_ms: Option<u64>,
        quiet_ms: u64,
    }

    #[derive(Clone, Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct WorkerRecord {
        launched: bool,
        reached_ready: bool,
        stop_requested_by_tool: bool,
        observed_stopped: bool,
        final_message: String,
        final_heartbeat: u16,
        final_sent: u8,
        ui_poll_count: u64,
        max_ui_poll_gap_ms: f64,
    }

    #[derive(Clone, Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ActionRecord {
        index: u8,
        scheduled_ms: u64,
        label: String,
        nested: bool,
        action_kind: String,
        action_label: String,
        action: serde_json::Value,
        expected_hold_ms: Option<u64>,
        status: String,
        submitted_offset_ms: Option<f64>,
        ack_offset_ms: Option<f64>,
        completed_offset_ms: Option<f64>,
        ack_seq: Option<u16>,
        observed_down_offset_ms: Option<f64>,
        observed_up_offset_ms: Option<f64>,
        observed_hold_native_ms: Option<i64>,
        observed_hold_wall_ms: Option<f64>,
        events_seen: usize,
        auto_repeats_ignored: usize,
        error: Option<String>,
    }

    #[derive(Clone, Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct EventRecord {
        #[serde(skip)]
        at: Instant,
        seq: u64,
        offset_ms: f64,
        gap_ms: f64,
        native_offset_ms: Option<i64>,
        native_gap_ms: Option<u32>,
        window: String,
        hwnd: String,
        message: u32,
        message_name: String,
        w_param: u64,
        l_param: i64,
        native_time_ms: Option<u32>,
        ime_virtual_key: Option<u16>,
        kind: String,
        input: Option<String>,
        transition: String,
        accepted: bool,
        expected: bool,
        ignored: bool,
        auto_repeat: bool,
        action_index: Option<u8>,
        reason: Option<String>,
    }

    #[derive(Clone, Debug, Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct RenewalCallRecord {
        index: u64,
        start_offset_ms: f64,
        end_offset_ms: f64,
        gap_from_previous_start_ms: Option<f64>,
        fresh_age_before_ms: f64,
        ok: bool,
        error: Option<String>,
    }

    #[derive(Clone, Debug, Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct RenewalRecord {
        enabled_scenario: bool,
        calls: Vec<RenewalCallRecord>,
        disabled_offset_ms: Option<f64>,
        calls_after_disable: u64,
        first_call_delay_ms: Option<f64>,
        max_call_interval_ms: f64,
        fresh_guard_ms: u64,
        worker_freshness_ms: u64,
    }

    #[derive(Clone, Debug, Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct HoldRecord {
        input: String,
        input_kind: String,
        target_ms: u64,
        minimum_ms: u64,
        early_tolerance_ms: u64,
        first_down_offset_ms: Option<f64>,
        first_up_offset_ms: Option<f64>,
        observed_native_ms: Option<i64>,
        observed_wall_ms: Option<f64>,
        sample_count: u64,
        max_sample_gap_ms: f64,
        auto_repeats_ignored: u64,
        repress_count: u64,
        early_release: bool,
        passed: bool,
    }

    #[derive(Clone, Debug, Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct LeaseRecord {
        trigger_offset_ms: Option<f64>,
        last_renew_start_offset_ms: Option<f64>,
        last_renew_end_offset_ms: Option<f64>,
        worker_stopped_offset_ms: Option<f64>,
        release_offset_ms: Option<f64>,
        async_clear_offset_ms: Option<f64>,
        release_from_last_renew_start_ms: Option<f64>,
        release_from_last_renew_end_ms: Option<f64>,
        release_from_stop_renew_ms: Option<f64>,
        async_clear_from_last_renew_start_ms: Option<f64>,
        async_clear_after_release_ms: Option<f64>,
        state_lease_limit_ms: u64,
        worker_freshness_limit_ms: u64,
        async_clear_grace_ms: u64,
        within_state_lease_margin: bool,
        within_worker_freshness_margin: bool,
        within_async_clear_from_last_renew: bool,
        within_async_clear_after_release: bool,
    }

    #[derive(Clone, Debug, Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StopRecord {
        trigger_offset_ms: Option<f64>,
        stop_call_offset_ms: Option<f64>,
        release_offset_ms: Option<f64>,
        release_latency_ms: Option<f64>,
        worker_stopped_offset_ms: Option<f64>,
    }

    #[derive(Clone, Debug, Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct BlurRecord {
        trigger_offset_ms: Option<f64>,
        show_window_call_offset_ms: Option<f64>,
        foreground_observed_offset_ms: Option<f64>,
        foreground_latency_ms: Option<f64>,
        foreground_hwnd: String,
        foreground_is_owned_secondary: bool,
        secondary_visible: bool,
        forced_foreground_api_used: bool,
        release_offset_ms: Option<f64>,
        release_latency_ms: Option<f64>,
        worker_stopped_offset_ms: Option<f64>,
        primary_events: usize,
        secondary_events: usize,
        merged_events: usize,
        post_release_events: usize,
    }

    #[derive(Clone, Debug, Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct NestedIntervalRecord {
        from_index: Option<u8>,
        to_index: u8,
        label: String,
        offset_from_hold_down_ms: Option<f64>,
        gap_from_previous_start_ms: Option<f64>,
        gap_from_previous_up_ms: Option<f64>,
        self_down_to_up_native_ms: Option<i64>,
    }

    #[derive(Clone, Debug, Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct CleanupRecord {
        started: bool,
        worker_stop_requested: bool,
        worker_stopped: bool,
        all_inputs_up: bool,
        cleanup_ms: f64,
        final_async_keys: Vec<String>,
        final_async_buttons: Vec<String>,
        extra_inputs_during_cleanup: usize,
        timed_out: bool,
    }

    #[derive(Clone, Debug, Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct CpuRecord {
        user_ms: f64,
        kernel_ms: f64,
        total_ms: f64,
        percent_one_core: f64,
    }

    #[derive(Clone, Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct CheckRecord {
        name: String,
        passed: bool,
        detail: String,
    }

    #[derive(Clone, Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Report {
        tool: &'static str,
        version: u32,
        scenario: Scenario,
        ok: bool,
        phase: String,
        failure: Option<String>,
        serial_suffix: String,
        started_unix_ms: u64,
        elapsed_ms: f64,
        identity: Option<IdentityRecord>,
        device: Option<ValidatedDevice>,
        plan: PlanRecord,
        worker: WorkerRecord,
        actions: Vec<ActionRecord>,
        events: Vec<EventRecord>,
        renewal: RenewalRecord,
        hold: HoldRecord,
        nested_intervals: Vec<NestedIntervalRecord>,
        lease: Option<LeaseRecord>,
        stop: Option<StopRecord>,
        blur: Option<BlurRecord>,
        release_latency_ms: Option<f64>,
        async_clear_latency_ms: Option<f64>,
        quiet_observed_ms: f64,
        cleanup: CleanupRecord,
        cpu: Option<CpuRecord>,
        checks: Vec<CheckRecord>,
    }

    impl Report {
        fn new(invocation: &Invocation, plan: &ScenarioPlan, started_unix_ms: u64) -> Self {
            let nested_start = 1;
            let finish_index = plan.finish_step().map(|step| step.index);
            let actions = plan
                .steps
                .iter()
                .map(|step| ActionRecord {
                    index: step.index,
                    scheduled_ms: step.scheduled_ms,
                    label: step.label.into(),
                    nested: step.scheduled_ms > 0
                        && !step.effect.is_empty_state()
                        && step.index >= nested_start
                        && Some(step.index) != finish_index,
                    action_kind: action_kind(&step.action).into(),
                    action_label: step.action.label(),
                    action: serde_json::to_value(&step.action).unwrap_or(serde_json::Value::Null),
                    expected_hold_ms: step.expected_hold_ms.or_else(|| {
                        if step.index == 0 && !step.effect.is_empty_state() {
                            plan.target_hold_ms
                        } else {
                            None
                        }
                    }),
                    status: "planned".into(),
                    submitted_offset_ms: None,
                    ack_offset_ms: None,
                    completed_offset_ms: None,
                    ack_seq: None,
                    observed_down_offset_ms: None,
                    observed_up_offset_ms: None,
                    observed_hold_native_ms: None,
                    observed_hold_wall_ms: None,
                    events_seen: 0,
                    auto_repeats_ignored: 0,
                    error: None,
                })
                .collect();
            let target = target_input(invocation.scenario);
            let lease = matches!(invocation.scenario, Scenario::Lease).then(LeaseRecord::default);
            let stop = matches!(invocation.scenario, Scenario::Stop).then(StopRecord::default);
            let blur = matches!(invocation.scenario, Scenario::Blur).then(BlurRecord::default);
            Self {
                tool: "meridian-pico-state-check",
                version: 1,
                scenario: invocation.scenario,
                ok: false,
                phase: "initializing".into(),
                failure: None,
                serial_suffix: suffix(&invocation.serial),
                started_unix_ms,
                elapsed_ms: 0.0,
                identity: None,
                device: None,
                plan: PlanRecord {
                    scenario: invocation.scenario.as_str().into(),
                    description: invocation.scenario.description().into(),
                    trigger: plan.trigger,
                    trigger_ms: plan.trigger_ms,
                    action_limit: plan.limit,
                    step_count: plan.steps.len(),
                    worker_duration_ms: plan.worker_duration_ms,
                    overall_timeout_ms: plan.overall_timeout_ms,
                    target_hold_ms: plan.target_hold_ms,
                    minimum_hold_ms: plan.minimum_hold_ms,
                    renewal_required_until_ms: plan.renewal_required_until_ms,
                    quiet_ms: plan.quiet_ms,
                },
                worker: WorkerRecord {
                    launched: false,
                    reached_ready: false,
                    stop_requested_by_tool: false,
                    observed_stopped: false,
                    final_message: String::new(),
                    final_heartbeat: 0,
                    final_sent: 0,
                    ui_poll_count: 0,
                    max_ui_poll_gap_ms: 0.0,
                },
                actions,
                events: Vec::new(),
                renewal: RenewalRecord {
                    enabled_scenario: plan.renewal_required_until_ms.is_some(),
                    fresh_guard_ms: TOOL_FRESH_GUARD_MS,
                    worker_freshness_ms: WORKER_FRESH_MS,
                    ..RenewalRecord::default()
                },
                hold: HoldRecord {
                    input: target.0,
                    input_kind: target.1,
                    target_ms: plan.target_hold_ms.unwrap_or(0),
                    minimum_ms: plan.minimum_hold_ms,
                    early_tolerance_ms: HOLD_EARLY_TOLERANCE_MS,
                    ..HoldRecord::default()
                },
                nested_intervals: Vec::new(),
                lease,
                stop,
                blur,
                release_latency_ms: None,
                async_clear_latency_ms: None,
                quiet_observed_ms: 0.0,
                cleanup: CleanupRecord::default(),
                cpu: None,
                checks: Vec::new(),
            }
        }

        fn check(&mut self, name: &str, passed: bool, detail: impl Into<String>) {
            self.checks.push(CheckRecord {
                name: name.into(),
                passed,
                detail: detail.into(),
            });
        }
    }

    pub fn entry() -> i32 {
        let args = env::args().skip(1).collect::<Vec<_>>();
        let invocation = match parse_invocation(&args) {
            Ok(value) => value,
            Err(message) => {
                eprintln!("state_check: {message}");
                eprintln!("usage: state_check <serial> --exercise <hold|lease|stop|blur|timed|stateMouse>");
                return 2;
            }
        };
        let started = Instant::now();
        let cpu_start = process_cpu_ticks();
        let plan = match build_plan(invocation.scenario) {
            Ok(plan) => plan,
            Err(message) => {
                eprintln!("state_check: {message}");
                return 1;
            }
        };
        let started_unix_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let mut report = Report::new(&invocation, &plan, started_unix_ms);
        progress(&format!(
            "scenario={} serial=...{} target={}",
            invocation.scenario.as_str(),
            suffix(&invocation.serial),
            invocation.scenario.description()
        ));
        let result = execute(&invocation, &plan, started, &mut report);
        report.elapsed_ms = round_ms(started.elapsed());
        let cpu_end = process_cpu_ticks();
        report.cpu = cpu_end.map(|end| cpu_record(cpu_start, end, started.elapsed()));
        report.ok = result.is_ok();
        report.failure = result.err();
        if report.ok {
            report.phase = "completed".into();
            progress(&format!(
                "PASS scenario={} actions={} hold={}ms",
                invocation.scenario.as_str(),
                report
                    .actions
                    .iter()
                    .filter(|action| action.status == "completed")
                    .count(),
                report.hold.observed_native_ms.unwrap_or(0)
            ));
        } else {
            progress(&format!(
                "FAIL scenario={} reason={}",
                invocation.scenario.as_str(),
                report.failure.as_deref().unwrap_or("unknown failure")
            ));
        }
        let json = serde_json::to_string(&report).unwrap_or_else(|_| "{}".into());
        println!("STATE_CHECK_JSON: {json}");
        let _ = io::stdout().flush();
        if report.ok {
            0
        } else {
            1
        }
    }

    fn parse_invocation(args: &[String]) -> Result<Invocation, String> {
        if args.len() != 3 {
            return Err("explicit arguments are required".into());
        }
        if args[1] != "--exercise" {
            return Err("the second argument must be --exercise".into());
        }
        let serial = args[0].to_ascii_uppercase();
        if serial.len() != 16 || !serial.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("serial must be the 16 hex characters reported by the device".into());
        }
        Ok(Invocation {
            serial,
            scenario: Scenario::parse(&args[2])?,
        })
    }

    fn execute(
        invocation: &Invocation,
        plan: &ScenarioPlan,
        started: Instant,
        report: &mut Report,
    ) -> Result<(), String> {
        set_dpi_awareness()?;
        let host = PadHost::new()?;
        report.check(
            "single-instance-and-private-windows",
            true,
            format!(
                "two newly created visible-owner windows owned by pid {}; duplicate class instances rejected",
                unsafe { GetCurrentProcessId() }
            ),
        );
        let birth = process_birth()?;
        let pid = unsafe { GetCurrentProcessId() };
        let primary_thread = window_thread(host.primary)?;
        let secondary_thread = window_thread(host.secondary)?;
        report.identity = Some(IdentityRecord {
            pid,
            birth: birth.text(),
            primary_hwnd: hex_handle(host.primary as usize),
            secondary_hwnd: hex_handle(host.secondary as usize),
            primary_thread_id: primary_thread,
            secondary_thread_id: secondary_thread,
            baseline_cursor: host.initial_cursor,
            primary_client: host.primary_rect.as_array(),
            secondary_rect: host.secondary_rect.as_array(),
        });
        report.check(
            "private-window-layout",
            host.primary_rect.contains(host.initial_cursor),
            format!(
                "cursor {:?} inside primary client {:?}; secondary {:?}",
                host.initial_cursor,
                host.primary_rect.as_array(),
                host.secondary_rect.as_array()
            ),
        );
        if !host.primary_rect.contains(host.initial_cursor) {
            return Err("the pointer is not inside the newly created primary window".into());
        }
        progress(&format!(
            "windows primary={} secondary={} pid={} birth={}",
            hex_handle(host.primary as usize),
            hex_handle(host.secondary as usize),
            pid,
            birth.text()
        ));
        let guard = Arc::new(LiveGuard::new(
            host.primary as usize,
            host.secondary as usize,
            pid,
            birth,
            primary_thread,
            secondary_thread,
            host.primary_rect,
        ));
        let live = {
            let guard = Arc::clone(&guard);
            move || guard.live()
        };
        let permit = Permit {
            serial: invocation.serial.clone(),
            hwnd: host.primary as usize,
            pid,
            birth: birth.text(),
            actions: plan.actions(),
            limit: plan.limit,
        };
        let worker = Worker::launch_bounded(permit, plan.worker_duration_ms, live)?;
        report.worker.launched = true;
        progress(&format!(
            "worker launched duration_ms={} actions={} limit={}",
            plan.worker_duration_ms,
            plan.steps.len(),
            plan.limit
        ));
        let mut policy = InputPolicy::default();
        let absolute_deadline = started + Duration::from_millis(plan.overall_timeout_ms);
        let run_result = run_runtime(
            plan,
            &worker,
            &host,
            &guard,
            &mut policy,
            report,
            absolute_deadline,
        );
        let cleanup_result = cleanup_runtime(
            &worker,
            &host,
            &guard,
            &mut policy,
            report,
            run_result.is_ok(),
        );
        let finalize_result = finalize_report(report, invocation, plan);
        RECORDING.store(false, Ordering::Release);
        ARMED.store(false, Ordering::Release);
        drop(worker);
        drop(host);
        drop(guard);
        match (run_result, cleanup_result, finalize_result) {
            (Err(run), _, _) => Err(run),
            (Ok(()), Err(clean), _) => Err(clean),
            (Ok(()), Ok(()), Err(check)) => Err(check),
            (Ok(()), Ok(()), Ok(())) => Ok(()),
        }
    }

    fn finalize_report(
        report: &mut Report,
        invocation: &Invocation,
        plan: &ScenarioPlan,
    ) -> Result<(), String> {
        let completed = report
            .actions
            .iter()
            .filter(|action| action.status == "completed")
            .count();
        let submitted = report
            .actions
            .iter()
            .filter(|action| action.status != "planned")
            .count();
        let acked = report
            .actions
            .iter()
            .filter(|action| action.ack_seq.is_some())
            .count();
        report.check(
            "action-count-completed",
            completed == plan.steps.len(),
            format!(
                "planned={} submitted={} acked={} completed={} workerSent={}",
                plan.steps.len(),
                submitted,
                acked,
                completed,
                report.worker.final_sent
            ),
        );
        report.check(
            "action-count-matches-worker",
            completed == acked && completed == usize::from(report.worker.final_sent),
            format!(
                "completed={} acked={} workerSent={}",
                completed, acked, report.worker.final_sent
            ),
        );
        report.check(
            "hold-above-six-actions",
            invocation.scenario != Scenario::Hold || (plan.steps.len() > 6 && completed > 6),
            format!(
                "scenario={} planned={} completed={}",
                invocation.scenario.as_str(),
                plan.steps.len(),
                completed
            ),
        );

        let nested = report
            .actions
            .iter()
            .filter(|action| action.nested)
            .map(|action| {
                (
                    action.index,
                    action.label.clone(),
                    action.observed_down_offset_ms,
                    action.observed_up_offset_ms,
                    action.observed_hold_native_ms,
                )
            })
            .collect::<Vec<_>>();
        let hold_down = report.hold.first_down_offset_ms.unwrap_or(0.0);
        let hold_up = report.hold.first_up_offset_ms;
        let mut previous_start = hold_down;
        let mut previous_up = hold_down;
        let mut previous_index = None;
        let mut intervals = Vec::with_capacity(nested.len());
        let mut ordered = true;
        for (index, label, down, up, native) in nested {
            let Some(down) = down else {
                ordered = false;
                intervals.push(NestedIntervalRecord {
                    from_index: previous_index,
                    to_index: index,
                    label,
                    offset_from_hold_down_ms: None,
                    gap_from_previous_start_ms: None,
                    gap_from_previous_up_ms: None,
                    self_down_to_up_native_ms: native,
                });
                continue;
            };
            if down < previous_up || hold_up.is_some_and(|release| down >= release) {
                ordered = false;
            }
            intervals.push(NestedIntervalRecord {
                from_index: previous_index,
                to_index: index,
                label,
                offset_from_hold_down_ms: Some(down - hold_down),
                gap_from_previous_start_ms: Some(down - previous_start),
                gap_from_previous_up_ms: Some(down - previous_up),
                self_down_to_up_native_ms: native,
            });
            previous_index = Some(index);
            previous_start = down;
            previous_up = up.unwrap_or(down);
        }
        report.nested_intervals = intervals;
        report.check(
            "nested-interval-order",
            ordered,
            format!(
                "{} nested steps kept strictly inside the target hold",
                report.nested_intervals.len()
            ),
        );

        let rejected = report
            .events
            .iter()
            .filter(|event| {
                !event.accepted
                    && matches!(
                        event.kind.as_str(),
                        "mouseMove" | "keyDown" | "keyUp" | "buttonDown" | "buttonUp" | "other"
                    )
            })
            .count();
        report.check(
            "no-out-of-range-input",
            rejected == 0,
            format!("{} rejected physical input events", rejected),
        );
        let rejected_moves = report
            .events
            .iter()
            .filter(|event| event.kind == "mouseMove" && !event.accepted)
            .count();
        let stationary_moves = report
            .events
            .iter()
            .filter(|event| {
                event.kind == "mouseMove" && event.accepted && event.transition == "stationary"
            })
            .count();
        report.check(
            "mouse-move-stationary-only",
            rejected_moves == 0,
            format!(
                "stationarySamePointIgnored={} displacedOrForeignRejected={}",
                stationary_moves, rejected_moves
            ),
        );
        let ignored_repeats = report
            .events
            .iter()
            .filter(|event| event.ignored && event.accepted && event.auto_repeat)
            .count();
        let bad_repeats = report
            .events
            .iter()
            .filter(|event| event.auto_repeat && !event.ignored)
            .count();
        report.check(
            "auto-repeat-keydown-classified",
            bad_repeats == 0,
            format!(
                "ignored={} unclassifiedAutoRepeats={}",
                ignored_repeats, bad_repeats
            ),
        );
        if let Some(disabled) = report.renewal.disabled_offset_ms {
            let after = report
                .renewal
                .calls
                .iter()
                .filter(|call| call.start_offset_ms > disabled + 0.5)
                .count();
            report.renewal.calls_after_disable = after as u64;
        }
        report.check(
            "renewal-never-called-after-disable",
            report.renewal.calls_after_disable == 0,
            format!(
                "{} renew calls after disabled offset",
                report.renewal.calls_after_disable
            ),
        );
        let post_release = report.hold.first_up_offset_ms.map_or(0, |release| {
            report
                .events
                .iter()
                .filter(|event| {
                    event.offset_ms > release + 0.5
                        && matches!(
                            event.kind.as_str(),
                            "keyDown" | "keyUp" | "buttonDown" | "buttonUp"
                        )
                })
                .count()
        });
        report.check(
            "post-release-no-input",
            post_release == 0,
            format!("{} input events after the target release", post_release),
        );
        if invocation.scenario == Scenario::Blur {
            let blur_submitted = report
                .actions
                .iter()
                .filter(|action| action.status != "planned")
                .count();
            report.check(
                "blur-no-new-action-after-trigger",
                plan.steps.len() == 1 && blur_submitted == 1 && report.worker.final_sent == 1,
                format!(
                    "planned={} submitted={} workerSent={}",
                    plan.steps.len(),
                    blur_submitted,
                    report.worker.final_sent
                ),
            );
        }
        report.check(
            "quiet-window-held",
            report.quiet_observed_ms + 1.0 >= plan.quiet_ms as f64,
            format!(
                "observed={:.1}ms required={}ms",
                report.quiet_observed_ms, plan.quiet_ms
            ),
        );
        report.check(
            "final-input-state-neutral",
            report.cleanup.all_inputs_up,
            format!(
                "keys={:?} buttons={:?}",
                report.cleanup.final_async_keys, report.cleanup.final_async_buttons
            ),
        );
        let failed = report
            .checks
            .iter()
            .filter(|check| !check.passed)
            .map(|check| check.name.clone())
            .collect::<Vec<_>>();
        if failed.is_empty() {
            Ok(())
        } else {
            Err(format!("failed report checks: {}", failed.join(", ")))
        }
    }

    fn run_runtime(
        plan: &ScenarioPlan,
        worker: &Worker,
        host: &PadHost,
        guard: &Arc<LiveGuard>,
        policy: &mut InputPolicy,
        report: &mut Report,
        absolute_deadline: Instant,
    ) -> Result<(), String> {
        report.phase = "waiting-foreground".into();
        progress("waiting for the bound private window to become foreground; switch normally and do not press keys");
        let mut ui_poll_last = Instant::now();
        loop {
            if Instant::now() >= absolute_deadline {
                return Err("total runtime timeout while waiting for foreground".into());
            }
            pump_messages();
            clear_raw_queue();
            if EMERGENCY.load(Ordering::Acquire) {
                return Err("Esc was pressed while waiting for foreground".into());
            }
            if CLOSE_REQUESTED.load(Ordering::Acquire) {
                return Err("private test window was closed while waiting for foreground".into());
            }
            let now = Instant::now();
            if now.duration_since(ui_poll_last) >= Duration::from_millis(250) {
                return Err("UI heartbeat loop stalled".into());
            }
            let state = worker
                .poll()
                .map_err(|error| format!("worker poll failed: {error}"))?;
            report.worker.ui_poll_count += 1;
            report.worker.max_ui_poll_gap_ms = report
                .worker
                .max_ui_poll_gap_ms
                .max(round_ms(now.duration_since(ui_poll_last)));
            ui_poll_last = now;
            update_worker_record(report, &state);
            if state.stopped {
                return Err(format!("worker stopped before ready: {}", state.message));
            }
            if state.ready {
                report.worker.reached_ready = true;
                let info = state
                    .device
                    .as_ref()
                    .ok_or("worker reported ready without device Info")?;
                let validated = validate_v3(plan, info)?;
                progress(&format!(
                    "V3 ready firmware={} limits={:?} patterns={} actions={}",
                    validated.firmware,
                    validated.limits,
                    validated.pattern_count,
                    validated.action_count
                ));
                report.device = Some(validated);
                report.check(
                    "v3-and-limits",
                    true,
                    "firmware is V3, Info.limits equals V3_LIMITS, heldState declared, patterns accepted by link::validate_for",
                );
                let baseline = guard.prepare_arm()?;
                report.identity.as_mut().unwrap().baseline_cursor = baseline.cursor;
                report.identity.as_mut().unwrap().primary_client = baseline.client.as_array();
                clear_raw_queue();
                guard.arm(baseline)?;
                report.phase = "running".into();
                progress(&format!(
                    "armed primary client={:?} cursor={:?}; starting scenario",
                    baseline.client.as_array(),
                    baseline.cursor
                ));
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }

        let mut runtime = Runtime::new(report.scenario, plan, worker, host, guard, policy, report);
        runtime.run(absolute_deadline)
    }

    struct Runtime<'a> {
        scenario: Scenario,
        plan: &'a ScenarioPlan,
        worker: &'a Worker,
        host: &'a PadHost,
        guard: &'a Arc<LiveGuard>,
        policy: &'a mut InputPolicy,
        report: &'a mut Report,
        run_started: Instant,
        anchor: Option<Anchor>,
        cursor: EventCursor,
        inflight: Option<Inflight>,
        next_step: usize,
        renewal_active: bool,
        fresh_since: Option<Instant>,
        last_renew_start: Option<Instant>,
        trigger_done: bool,
        trigger_time: Option<Instant>,
        release_request_time: Option<Instant>,
        release_observed_time: Option<Instant>,
        async_clear_time: Option<Instant>,
        worker_stopped_time: Option<Instant>,
        foreground_observed_time: Option<Instant>,
        quiet_start: Option<Instant>,
        quiet_end: Option<Instant>,
        hold_event_cursor: usize,
        hold_last_sample: Option<Instant>,
        hold_samples: u64,
        hold_max_gap_ms: f64,
        last_full_scan: Option<Instant>,
        last_ui_poll: Instant,
        last_state: Option<WorkerState>,
        complete: bool,
    }

    #[derive(Clone, Copy)]
    struct Anchor {
        at: Instant,
        native_ms: u32,
    }

    #[derive(Default)]
    struct EventCursor {
        seq: u64,
        prev_at: Option<Instant>,
        prev_native_ms: Option<u32>,
    }

    struct Inflight {
        index: usize,
        effect: StepEffect,
        receiver: Option<Receiver<Result<u16, String>>>,
        submitted_at: Instant,
        ack_at: Option<Instant>,
        ack_seq: Option<u16>,
    }

    impl<'a> Runtime<'a> {
        fn new(
            scenario: Scenario,
            plan: &'a ScenarioPlan,
            worker: &'a Worker,
            host: &'a PadHost,
            guard: &'a Arc<LiveGuard>,
            policy: &'a mut InputPolicy,
            report: &'a mut Report,
        ) -> Self {
            Self {
                scenario,
                plan,
                worker,
                host,
                guard,
                policy,
                report,
                run_started: Instant::now(),
                anchor: None,
                cursor: EventCursor::default(),
                inflight: None,
                next_step: 0,
                renewal_active: plan.renewal_required_until_ms.is_some(),
                fresh_since: None,
                last_renew_start: None,
                trigger_done: false,
                trigger_time: None,
                release_request_time: None,
                release_observed_time: None,
                async_clear_time: None,
                worker_stopped_time: None,
                foreground_observed_time: None,
                quiet_start: None,
                quiet_end: None,
                hold_event_cursor: 0,
                hold_last_sample: None,
                hold_samples: 0,
                hold_max_gap_ms: 0.0,
                last_full_scan: None,
                last_ui_poll: Instant::now(),
                last_state: None,
                complete: false,
            }
        }

        fn run(&mut self, deadline: Instant) -> Result<(), String> {
            loop {
                if Instant::now() >= deadline {
                    return Err("total runtime timeout".into());
                }
                if EMERGENCY.load(Ordering::Acquire) {
                    return Err("Esc emergency stop was requested".into());
                }
                if CLOSE_REQUESTED.load(Ordering::Acquire) {
                    return Err("private test window received a close request".into());
                }
                self.pump_and_classify()?;
                self.poll_worker()?;
                self.handle_inflight()?;
                self.maybe_submit_next()?;
                self.maybe_trigger()?;
                self.renew_if_needed()?;
                self.monitor()?;
                self.update_hold_samples()?;
                self.advance_release_and_quiet()?;
                if self.complete {
                    return Ok(());
                }
                thread::sleep(Duration::from_millis(1));
            }
        }

        fn offset(&self, at: Instant) -> f64 {
            round_ms(match self.anchor {
                Some(anchor) => at.saturating_duration_since(anchor.at),
                None => at.saturating_duration_since(self.run_started),
            })
        }

        fn pump_and_classify(&mut self) -> Result<(), String> {
            pump_messages();
            let raw = take_raw_queue();
            for message in raw {
                self.process_raw(message)?;
            }
            Ok(())
        }

        fn process_raw(&mut self, raw: RawMessage) -> Result<(), String> {
            let parsed = parse_raw_message(&raw);
            if let ParsedRaw::Control(kind) = &parsed {
                let expected = match *kind {
                    "WM_ACTIVATE" => {
                        let active = (raw.w & 0xffff) as u32 != WA_INACTIVE;
                        match (raw.role, active) {
                            (WindowRole::Primary, false) => {
                                self.scenario == Scenario::Blur && self.trigger_done
                            }
                            (WindowRole::Secondary, true) => {
                                self.scenario == Scenario::Blur && self.trigger_done
                            }
                            _ => false,
                        }
                    }
                    "WM_KILLFOCUS" => {
                        raw.role == WindowRole::Primary
                            && self.scenario == Scenario::Blur
                            && self.trigger_done
                    }
                    "WM_CLOSE" => false,
                    _ => false,
                };
                let reason = (!expected).then(|| {
                    format!(
                        "unexpected control message {} on {}",
                        control_name(&parsed),
                        raw.role.as_str()
                    )
                });
                append_event(
                    self.report,
                    &mut self.cursor,
                    self.anchor,
                    self.run_started,
                    &raw,
                    &parsed,
                    None,
                    None,
                    expected,
                    reason.clone(),
                );
                if let Some(reason) = reason {
                    if raw.msg == WM_ACTIVATE
                        && raw.role == WindowRole::Primary
                        && (raw.w & 0xffff) as u32 == WA_INACTIVE
                    {
                        PRIMARY_FOCUS_LOST.store(true, Ordering::Release);
                    }
                    return Err(reason);
                }
                return Ok(());
            }

            let action_index = self.inflight.as_ref().map(|value| value.index as u8);
            let decision = match &parsed {
                ParsedRaw::KeyDown {
                    name,
                    auto_repeat,
                    flags_valid,
                } => {
                    if !flags_valid {
                        GateDecision::Reject(format!(
                            "invalid KeyDown lParam transition flags for {name}"
                        ))
                    } else {
                        self.policy.on_key_down(name, *auto_repeat)
                    }
                }
                ParsedRaw::KeyUp { name, flags_valid } => {
                    if !flags_valid {
                        GateDecision::Reject(format!(
                            "invalid KeyUp lParam transition flags for {name}"
                        ))
                    } else {
                        self.policy.on_key_up(name)
                    }
                }
                ParsedRaw::ButtonDown { name } => self.policy.on_button_down(name),
                ParsedRaw::ButtonUp { name } => self.policy.on_button_up(name),
                ParsedRaw::MouseMove { client_point } => {
                    match inspect_mouse_move(&raw, self.host, self.guard) {
                        Ok(true) => GateDecision::IgnoredStationaryMouseMove,
                        Ok(false) => GateDecision::Reject(format!(
                            "WM_MOUSEMOVE displaced or outside owned client: client={client_point:?}"
                        )),
                        Err(reason) => GateDecision::Reject(reason),
                    }
                }
                ParsedRaw::Other { reason } => GateDecision::Reject(reason.clone()),
                ParsedRaw::Control(_) => unreachable!(),
            };
            if decision.accepted()
                && !decision.ignored()
                && self.anchor.is_none()
                && action_index == Some(0)
                && matches!(
                    &parsed,
                    ParsedRaw::KeyDown {
                        auto_repeat: false,
                        ..
                    } | ParsedRaw::ButtonDown { .. }
                )
            {
                self.anchor = Some(Anchor {
                    at: raw.at,
                    native_ms: raw.native_ms,
                });
            }
            let accepted = decision.accepted();
            let ignored = decision.ignored();
            let reason = decision.reject_reason().map(str::to_owned);
            append_event(
                self.report,
                &mut self.cursor,
                self.anchor,
                self.run_started,
                &raw,
                &parsed,
                Some(&decision),
                action_index,
                accepted,
                reason.clone(),
            );
            if !accepted {
                INTRUSION.store(true, Ordering::Release);
                return Err(format!(
                    "input violation: {}",
                    reason.unwrap_or_else(|| "unexpected input".into())
                ));
            }
            if !ignored && matches!(decision, GateDecision::ExpectedUp | GateDecision::Release) {
                let target = target_input(self.scenario);
                let released = match &parsed {
                    ParsedRaw::KeyUp { name, .. } => target.1 == "key" && name == &target.0,
                    ParsedRaw::ButtonUp { name } => target.1 == "button" && name == &target.0,
                    _ => false,
                };
                if released {
                    self.release_observed_time.get_or_insert(raw.at);
                    if self.report.hold.first_up_offset_ms.is_none() {
                        self.report.hold.first_up_offset_ms = Some(self.offset(raw.at));
                    }
                }
            }
            let tap_release_check = if ignored || decision != GateDecision::ExpectedUp {
                None
            } else if let Some(inflight) = &self.inflight {
                let target = inflight.effect.input_set();
                match &parsed {
                    ParsedRaw::KeyUp { name, .. }
                        if target.keys.len() == 1 && target.keys[0] == *name =>
                    {
                        Some((inflight.index, name.clone(), false))
                    }
                    ParsedRaw::ButtonUp { name }
                        if target.buttons.len() == 1 && target.buttons[0] == *name =>
                    {
                        Some((inflight.index, name.clone(), true))
                    }
                    _ => None,
                }
            } else {
                None
            };
            if let Some((index, name, button)) = tap_release_check {
                self.check_tap_early_release(index, &name, button)?;
            }
            Ok(())
        }

        fn check_tap_early_release(
            &self,
            action_index: usize,
            name: &str,
            button: bool,
        ) -> Result<(), String> {
            let step = self
                .plan
                .steps
                .get(action_index)
                .ok_or("inflight action index out of range")?;
            let Some(expected) = step.expected_hold_ms else {
                return Ok(());
            };
            let down_kind = if button { "buttonDown" } else { "keyDown" };
            let up_kind = if button { "buttonUp" } else { "keyUp" };
            let down = self.report.events.iter().rev().find(|event| {
                event.action_index == Some(action_index as u8)
                    && event.kind == down_kind
                    && event.input.as_deref() == Some(name)
                    && event.accepted
                    && !event.ignored
            });
            let up = self.report.events.iter().rev().find(|event| {
                event.action_index == Some(action_index as u8)
                    && event.kind == up_kind
                    && event.input.as_deref() == Some(name)
                    && event.accepted
                    && !event.ignored
            });
            let (Some(down), Some(up)) = (down, up) else {
                return Ok(());
            };
            let down_native = down.native_offset_ms.ok_or("missing native KeyDown time")?;
            let up_native = up.native_offset_ms.ok_or("missing native KeyUp time")?;
            let observed = up_native.saturating_sub(down_native);
            if observed < 0 {
                return Err(format!(
                    "native clock moved backwards for action {action_index}"
                ));
            }
            if early_hold_release(observed as u64, expected) {
                return Err(format!(
                    "early release: action {} held {} ms, required {} ms",
                    action_index + 1,
                    observed,
                    expected
                ));
            }
            Ok(())
        }

        fn poll_worker(&mut self) -> Result<(), String> {
            let now = Instant::now();
            let gap = now.saturating_duration_since(self.last_ui_poll);
            if gap >= Duration::from_millis(250) {
                return Err("UI/generic heartbeat stalled beyond 250 ms".into());
            }
            let state = self
                .worker
                .poll()
                .map_err(|error| format!("worker poll failed: {error}"))?;
            self.report.worker.ui_poll_count += 1;
            self.report.worker.max_ui_poll_gap_ms =
                self.report.worker.max_ui_poll_gap_ms.max(round_ms(gap));
            self.last_ui_poll = now;
            update_worker_record(self.report, &state);
            if state.stopped && self.worker_stopped_time.is_none() {
                self.worker_stopped_time = Some(now);
                let offset = self.offset(now);
                match self.scenario {
                    Scenario::Lease => {
                        if let Some(record) = self.report.lease.as_mut() {
                            record.worker_stopped_offset_ms = Some(offset);
                        }
                    }
                    Scenario::Stop => {
                        if let Some(record) = self.report.stop.as_mut() {
                            record.worker_stopped_offset_ms = Some(offset);
                        }
                    }
                    Scenario::Blur => {
                        if let Some(record) = self.report.blur.as_mut() {
                            record.worker_stopped_offset_ms = Some(offset);
                        }
                    }
                    _ => {}
                }
            }
            let stop_scenarios = matches!(
                self.scenario,
                Scenario::Lease | Scenario::Stop | Scenario::Blur
            );
            let allowed_stop = stop_scenarios && self.trigger_done;
            if state.stopped && !allowed_stop {
                return Err(format!("worker stopped unexpectedly: {}", state.message));
            }
            if self.quiet_start.is_some() && state.stopped != stop_scenarios {
                return Err(if stop_scenarios {
                    "worker failed to stay stopped during post-release quiet verification".into()
                } else {
                    "worker stopped during post-release quiet verification".into()
                });
            }
            self.last_state = Some(state);
            Ok(())
        }

        fn maybe_submit_next(&mut self) -> Result<(), String> {
            if self.inflight.is_some() || self.complete || self.quiet_start.is_some() {
                return Ok(());
            }
            if self.next_step >= self.plan.steps.len() {
                return Ok(());
            }
            let step = &self.plan.steps[self.next_step];
            if self.next_step > 0 {
                let anchor = self
                    .anchor
                    .ok_or("cannot schedule next step without anchor")?;
                let due = anchor.at + Duration::from_millis(step.scheduled_ms);
                if Instant::now() < due {
                    return Ok(());
                }
            }
            self.submit_step(self.next_step)
        }

        fn submit_step(&mut self, step_index: usize) -> Result<(), String> {
            if self.inflight.is_some() {
                return Err("attempted to submit a second action while one is in flight".into());
            }
            let step = &self.plan.steps[step_index];
            if step.effect.is_empty_state() {
                let fresh = self
                    .fresh_since
                    .ok_or("empty-state release requested without an active state lease")?;
                if fresh.elapsed() >= Duration::from_millis(TOOL_FRESH_GUARD_MS) {
                    return Err("state freshness expired before release submission".into());
                }
                self.renewal_active = false;
                if let Some(anchor) = self.anchor {
                    self.report.renewal.disabled_offset_ms = Some(round_ms(
                        Instant::now().saturating_duration_since(anchor.at),
                    ));
                }
            }
            match &step.effect {
                StepEffect::State(target) => self.policy.begin_state(target)?,
                StepEffect::Tap(target) => self.policy.begin_tap(target)?,
            }
            self.guard.check_now()?;
            let submitted_at = Instant::now();
            let submitted_offset = self.offset(submitted_at);
            let receiver = self
                .worker
                .submit(step.action.clone())
                .map_err(|error| format!("submit action {} failed: {error}", step_index + 1))?;
            self.report.actions[step_index].status = "submitted".into();
            self.report.actions[step_index].submitted_offset_ms = Some(submitted_offset);
            if step.effect.is_empty_state() {
                self.release_request_time = Some(submitted_at);
                progress(&format!(
                    "{} submit {} ({})",
                    step_index + 1,
                    step.action.label(),
                    step.label
                ));
            } else {
                progress(&format!(
                    "{} submit {} ({})",
                    step_index + 1,
                    step.action.label(),
                    step.label
                ));
            }
            self.inflight = Some(Inflight {
                index: step_index,
                effect: step.effect.clone(),
                receiver: Some(receiver),
                submitted_at,
                ack_at: None,
                ack_seq: None,
            });
            self.next_step += 1;
            Ok(())
        }

        fn handle_inflight(&mut self) -> Result<(), String> {
            let Some(index) = self.inflight.as_ref().map(|inflight| inflight.index) else {
                return Ok(());
            };
            let now = Instant::now();
            let offset = self.offset(now);
            let received = self
                .inflight
                .as_ref()
                .and_then(|inflight| inflight.receiver.as_ref())
                .map(|receiver| receiver.try_recv());
            if let Some(received) = received {
                match received {
                    Ok(Ok(seq)) => {
                        let expected_seq = index as u16 + 1;
                        if seq != expected_seq {
                            return Err(format!(
                                "action {} ACK sequence {seq} != expected {expected_seq}",
                                index + 1
                            ));
                        }
                        {
                            let inflight = self.inflight.as_mut().unwrap();
                            inflight.receiver = None;
                            inflight.ack_at = Some(now);
                            inflight.ack_seq = Some(seq);
                        }
                        let record = &mut self.report.actions[index];
                        record.status = "acked".into();
                        record.ack_offset_ms = Some(offset);
                        record.ack_seq = Some(seq);
                        progress(&format!(
                            "{} ack seq={} at {:.1} ms",
                            index + 1,
                            seq,
                            offset
                        ));
                    }
                    Ok(Err(error)) => {
                        let message = format!("action {} failed: {error}", index + 1);
                        self.report.actions[index].status = "failed".into();
                        self.report.actions[index].error = Some(message.clone());
                        return Err(message);
                    }
                    Err(TryRecvError::Empty) => {}
                    Err(TryRecvError::Disconnected) => {
                        let message = format!("action {} feedback channel disconnected", index + 1);
                        self.report.actions[index].status = "failed".into();
                        self.report.actions[index].error = Some(message.clone());
                        return Err(message);
                    }
                }
            }
            let (submitted_at, ack_at, effect) = {
                let inflight = self.inflight.as_ref().unwrap();
                (
                    inflight.submitted_at,
                    inflight.ack_at,
                    inflight.effect.clone(),
                )
            };
            let Some(ack_at) = ack_at else {
                if submitted_at.elapsed() > Duration::from_millis(ACTION_TIMEOUT_MS) {
                    let message = format!("action {} timed out waiting for ACK", index + 1);
                    self.report.actions[index].status = "failed".into();
                    self.report.actions[index].error = Some(message.clone());
                    return Err(message);
                }
                return Ok(());
            };
            let transition_complete = match &effect {
                StepEffect::State(target) => self.policy.state_complete(target),
                StepEffect::Tap(_) => self.policy.tap_complete(),
            };
            if !transition_complete {
                if ack_at.elapsed() > Duration::from_millis(ACTION_MESSAGE_GRACE_MS) {
                    let message = format!(
                        "action {} was acknowledged but its Windows transition was not observed",
                        index + 1
                    );
                    self.report.actions[index].status = "failed".into();
                    self.report.actions[index].error = Some(message.clone());
                    return Err(message);
                }
                return Ok(());
            }
            let completed_at = Instant::now();
            if let StepEffect::Tap(_) = &effect {
                self.policy.finish_tap()?;
            }
            summarize_action(self.report, index, completed_at, self.anchor);
            self.report.actions[index].status = "completed".into();
            if let StepEffect::State(target) = &effect {
                if !target.is_empty() {
                    self.fresh_since = Some(completed_at);
                    self.last_renew_start = None;
                    self.report.hold.target_ms = self.plan.target_hold_ms.unwrap_or(0);
                } else {
                    self.renewal_active = false;
                }
            }
            if self.scenario == Scenario::Timed && self.release_request_time.is_none() {
                self.release_request_time = self.anchor.map(|anchor| {
                    anchor.at + Duration::from_millis(self.plan.target_hold_ms.unwrap_or(0))
                });
            }
            if let Some(expected) = self.plan.steps[index].expected_hold_ms {
                let record = &self.report.actions[index];
                let observed = record.observed_hold_native_ms.unwrap_or(-1);
                if observed >= 0 && early_hold_release(observed as u64, expected) {
                    let message = format!(
                        "action {} early release: {} ms < {} ms",
                        index + 1,
                        observed,
                        expected
                    );
                    self.report.actions[index].status = "failed".into();
                    self.report.actions[index].error = Some(message.clone());
                    return Err(message);
                }
            }
            self.inflight = None;
            progress(&format!("{} complete", index + 1));
            Ok(())
        }

        fn maybe_trigger(&mut self) -> Result<(), String> {
            if self.trigger_done || self.plan.trigger == Trigger::None {
                return Ok(());
            }
            let Some(trigger_ms) = self.plan.trigger_ms else {
                return Ok(());
            };
            let Some(anchor) = self.anchor else {
                return Ok(());
            };
            if self.inflight.is_some()
                || self.next_step == 0
                || Instant::now() < anchor.at + Duration::from_millis(trigger_ms)
            {
                return Ok(());
            }
            if self.fresh_since.is_none() || !self.renewal_active {
                return Err("trigger reached without an active held state".into());
            }
            if self
                .fresh_since
                .is_some_and(|fresh| fresh.elapsed() >= Duration::from_millis(TOOL_FRESH_GUARD_MS))
            {
                return Err("state freshness expired before planned trigger".into());
            }
            self.guard.check_now()?;
            let now = Instant::now();
            let offset = self.offset(now);
            self.renewal_active = false;
            self.trigger_done = true;
            self.trigger_time = Some(now);
            self.report.renewal.disabled_offset_ms = Some(offset);
            self.policy.begin_release_only();
            match self.plan.trigger {
                Trigger::LeaseStopRenew => {
                    let lease = self.report.lease.get_or_insert_with(LeaseRecord::default);
                    lease.trigger_offset_ms = Some(offset);
                    lease.state_lease_limit_ms = V3_LIMITS.state_lease_ms;
                    lease.worker_freshness_limit_ms = WORKER_FRESH_MS;
                    lease.async_clear_grace_ms = ASYNC_CLEAR_GRACE_MS;
                    self.release_request_time = Some(now);
                    progress(&format!(
                        "lease plan: renewal disabled at {:.1} ms; continuing UI/worker heartbeat",
                        offset
                    ));
                }
                Trigger::StopWorker => {
                    let call_at = Instant::now();
                    let call_offset = self.offset(call_at);
                    self.worker.stop();
                    self.report.worker.stop_requested_by_tool = true;
                    if let Some(record) = self.report.stop.as_mut() {
                        record.trigger_offset_ms = Some(offset);
                        record.stop_call_offset_ms = Some(call_offset);
                    }
                    self.release_request_time = Some(call_at);
                    progress(&format!(
                        "stop plan: Worker.stop() issued at {:.1} ms",
                        call_offset
                    ));
                }
                Trigger::BlurWindow => {
                    validate_window_identity(
                        self.host.secondary as usize,
                        SECONDARY_TAG,
                        WindowRole::Secondary,
                    )?;
                    let show_at = Instant::now();
                    unsafe {
                        ShowWindow(self.host.secondary, SW_SHOWNORMAL);
                        UpdateWindow(self.host.secondary);
                    }
                    let show_offset = self.offset(show_at);
                    let record = self.report.blur.get_or_insert_with(BlurRecord::default);
                    record.trigger_offset_ms = Some(offset);
                    record.forced_foreground_api_used = false;
                    record.show_window_call_offset_ms = Some(show_offset);
                    self.release_request_time = Some(show_at);
                    progress(&format!(
                        "blur plan: ShowWindow(SW_SHOWNORMAL) on owned blank secondary at {:.1} ms; no SetForegroundWindow/SetFocus",
                        show_offset
                    ));
                }
                Trigger::None => {}
            }
            Ok(())
        }

        fn renew_if_needed(&mut self) -> Result<(), String> {
            if !self.renewal_active {
                return Ok(());
            }
            let Some(fresh) = self.fresh_since else {
                return Ok(());
            };
            let now = Instant::now();
            let fresh_age = now.saturating_duration_since(fresh);
            let since_last = self
                .last_renew_start
                .map(|previous| now.saturating_duration_since(previous));
            let decision = renewal_decision(
                fresh_age.as_millis() as u64,
                since_last.map(|duration| duration.as_millis() as u64),
            );
            match decision {
                RenewalDecision::Stale => Err(format!(
                    "state renewal guard exceeded: {:.1} ms >= {} ms; stopping",
                    round_ms(fresh_age),
                    TOOL_FRESH_GUARD_MS
                )),
                RenewalDecision::Wait => Ok(()),
                RenewalDecision::Call => {
                    let start = Instant::now();
                    let start_offset = self.offset(start);
                    let gap = self
                        .last_renew_start
                        .map(|previous| round_ms(start.saturating_duration_since(previous)));
                    let result = self.worker.renew_state();
                    let end = Instant::now();
                    let end_offset = self.offset(end);
                    let index = self.report.renewal.calls.len() as u64 + 1;
                    let ok = result.is_ok();
                    let error = result.err();
                    if index == 1 {
                        self.report.renewal.first_call_delay_ms = Some(round_ms(fresh_age));
                    }
                    if let Some(gap) = gap {
                        self.report.renewal.max_call_interval_ms =
                            self.report.renewal.max_call_interval_ms.max(gap);
                    }
                    self.report.renewal.calls.push(RenewalCallRecord {
                        index,
                        start_offset_ms: start_offset,
                        end_offset_ms: end_offset,
                        gap_from_previous_start_ms: gap,
                        fresh_age_before_ms: round_ms(fresh_age),
                        ok,
                        error: error.clone(),
                    });
                    if let Some(error) = error {
                        return Err(format!("renew_state failed: {error}"));
                    }
                    self.last_renew_start = Some(start);
                    self.fresh_since = Some(end);
                    if self.scenario == Scenario::Lease {
                        if let Some(record) = self.report.lease.as_mut() {
                            record.last_renew_start_offset_ms = Some(start_offset);
                            record.last_renew_end_offset_ms = Some(end_offset);
                        }
                    }
                    Ok(())
                }
            }
        }

        fn monitor(&mut self) -> Result<(), String> {
            let blur_phase = self.scenario == Scenario::Blur && self.trigger_done;
            if blur_phase {
                self.monitor_blur_phase()?;
            } else {
                self.guard.check_now()?;
            }
            let now = Instant::now();
            if let Some(last) = self.last_full_scan {
                if now.saturating_duration_since(last) < Duration::from_millis(EVENT_SCAN_MS)
                    && self.quiet_start.is_none()
                    && self.release_observed_time.is_none()
                {
                    return Ok(());
                }
            }
            let keys = async_down_keys();
            let buttons = async_down_buttons();
            self.last_full_scan = Some(now);
            let unexpected_keys = self.policy.unexpected_async_keys(&keys);
            let unexpected_buttons = self.policy.unexpected_async_buttons(&buttons);
            if !unexpected_keys.is_empty() || !unexpected_buttons.is_empty() {
                let reason = format!(
                    "asynchronous input outside plan: keys={unexpected_keys:?} buttons={unexpected_buttons:?}"
                );
                self.append_synthetic("physicalScan", false, "unexpected", &reason);
                INTRUSION.store(true, Ordering::Release);
                return Err(reason);
            }
            let missing_keys = self.policy.missing_held_keys(&keys);
            let missing_buttons = self.policy.missing_held_buttons(&buttons);
            if !missing_keys.is_empty() || !missing_buttons.is_empty() {
                self.pump_and_classify()?;
                let keys_retry = async_down_keys();
                let buttons_retry = async_down_buttons();
                let missing_keys = self.policy.missing_held_keys(&keys_retry);
                let missing_buttons = self.policy.missing_held_buttons(&buttons_retry);
                if !missing_keys.is_empty() || !missing_buttons.is_empty() {
                    let reason = format!(
                        "held input no longer physically down before authorized release: keys={missing_keys:?} buttons={missing_buttons:?}"
                    );
                    self.append_synthetic("physicalScan", false, "earlyRelease", &reason);
                    return Err(reason);
                }
            }
            Ok(())
        }

        fn monitor_blur_phase(&mut self) -> Result<(), String> {
            self.guard.check_resource_identity()?;
            let baseline = self.guard.baseline()?;
            check_pointer_matches(baseline)?;
            hit_primary_client(self.guard.primary as HWND, baseline.client, baseline.cursor)?;
            let foreground = unsafe { GetForegroundWindow() };
            let secondary_visible = unsafe { IsWindowVisible(self.host.secondary) } != 0;
            let foreground_is_secondary = foreground == self.host.secondary;
            if let Some(record) = self.report.blur.as_mut() {
                record.secondary_visible = secondary_visible;
                record.foreground_hwnd = hex_handle(foreground as usize);
                record.foreground_is_owned_secondary = foreground_is_secondary;
            }
            if foreground_is_secondary && secondary_visible {
                if self.foreground_observed_time.is_none() {
                    let now = Instant::now();
                    let observed_offset = self.offset(now);
                    self.foreground_observed_time = Some(now);
                    if let Some(record) = self.report.blur.as_mut() {
                        record.foreground_observed_offset_ms = Some(observed_offset);
                        if let Some(trigger) = self.trigger_time {
                            record.foreground_latency_ms =
                                Some(round_ms(now.saturating_duration_since(trigger)));
                        }
                    }
                    progress(&format!(
                        "blur plan: owned secondary became foreground normally at {:.1} ms",
                        observed_offset
                    ));
                }
                return Ok(());
            }
            if self.foreground_observed_time.is_some() {
                return Err(format!(
                    "foreground left the owned secondary window: {}",
                    hex_handle(foreground as usize)
                ));
            }
            if foreground == self.host.primary {
                if let Some(trigger) = self.trigger_time {
                    if trigger.elapsed() > Duration::from_millis(BLUR_FOREGROUND_LIMIT_MS) {
                        return Err(
                            "owned secondary window did not become foreground without forced focus"
                                .into(),
                        );
                    }
                }
                return Ok(());
            }
            Err(format!(
                "foreground changed to an unowned window during blur test: {}",
                hex_handle(foreground as usize)
            ))
        }

        fn update_hold_samples(&mut self) -> Result<(), String> {
            let hold = &self.report.hold;
            let target = hold.input.clone();
            let kind = hold.input_kind.clone();
            let new_events = self
                .report
                .events
                .len()
                .saturating_sub(self.hold_event_cursor);
            if new_events > 0 {
                let start = self.hold_event_cursor;
                for event in &self.report.events[start..] {
                    let matches_input = event.input.as_deref() == Some(target.as_str());
                    if !matches_input {
                        continue;
                    }
                    let is_down = event.kind == format!("{kind}Down");
                    let is_up = event.kind == format!("{kind}Up");
                    if is_down
                        && event.accepted
                        && !event.ignored
                        && event.transition == "down"
                        && self.report.hold.first_down_offset_ms.is_none()
                    {
                        self.report.hold.first_down_offset_ms = Some(event.offset_ms);
                    }
                    if is_down && event.ignored && event.accepted {
                        self.report.hold.auto_repeats_ignored += 1;
                    }
                    if is_down
                        && !event.ignored
                        && event.transition != "down"
                        && event.offset_ms
                            >= self.report.hold.first_up_offset_ms.unwrap_or(f64::INFINITY)
                    {
                        self.report.hold.repress_count += 1;
                    }
                    if is_up
                        && event.accepted
                        && !event.ignored
                        && matches!(event.transition.as_str(), "up" | "release")
                        && self.report.hold.first_up_offset_ms.is_none()
                    {
                        self.report.hold.first_up_offset_ms = Some(event.offset_ms);
                    }
                }
                self.hold_event_cursor = self.report.events.len();
            }
            if self.report.hold.first_down_offset_ms.is_some()
                && self.report.hold.first_up_offset_ms.is_none()
                && token_physically_down(&target, &kind)
            {
                let now = Instant::now();
                self.hold_samples += 1;
                if let Some(previous) = self.hold_last_sample {
                    self.hold_max_gap_ms = self
                        .hold_max_gap_ms
                        .max(round_ms(now.saturating_duration_since(previous)));
                }
                self.hold_last_sample = Some(now);
                self.report.hold.sample_count = self.hold_samples;
                self.report.hold.max_sample_gap_ms = self.hold_max_gap_ms;
            }
            Ok(())
        }

        fn advance_release_and_quiet(&mut self) -> Result<(), String> {
            if self.quiet_start.is_some() {
                return self.verify_quiet();
            }
            let explicit_finish = self.plan.finish_step().map(|step| step.index as usize);
            let finished_release_action = explicit_finish.is_some()
                && self.next_step > explicit_finish.unwrap()
                && self
                    .report
                    .actions
                    .get(explicit_finish.unwrap())
                    .is_some_and(|action| action.status == "completed");
            let timed_finished = self.scenario == Scenario::Timed
                && self
                    .report
                    .actions
                    .first()
                    .is_some_and(|action| action.status == "completed");
            let trigger_release = matches!(
                self.scenario,
                Scenario::Lease | Scenario::Stop | Scenario::Blur
            ) && self.trigger_done;

            if self.release_request_time.is_some() && self.release_observed_time.is_none() {
                if let Some((at, offset)) = self.hold_first_up_marker() {
                    self.release_observed_time = Some(at);
                    if self.report.hold.first_up_offset_ms.is_none() {
                        self.report.hold.first_up_offset_ms = Some(offset);
                    }
                }
            }
            if self.release_request_time.is_some()
                && self.release_observed_time.is_some()
                && self.async_clear_time.is_none()
                && self.policy.active_down_keys().is_empty()
                && self.policy.active_down_buttons().is_empty()
                && async_down_keys().is_empty()
                && async_down_buttons().is_empty()
            {
                self.async_clear_time = Some(Instant::now());
                if let Some(request) = self.release_request_time {
                    self.report.async_clear_latency_ms = Some(round_ms(
                        self.async_clear_time
                            .unwrap()
                            .saturating_duration_since(request),
                    ));
                }
            }

            let gate_clear = self.policy.active_down_keys().is_empty()
                && self.policy.active_down_buttons().is_empty();
            let release_done = if trigger_release {
                gate_clear
                    && self.release_observed_time.is_some()
                    && self.async_clear_time.is_some()
                    && self.worker_stopped_time.is_some()
            } else if explicit_finish.is_some() {
                finished_release_action
                    && self.async_clear_time.is_some()
                    && self.release_observed_time.is_some()
            } else {
                timed_finished
                    && self.async_clear_time.is_some()
                    && self.release_observed_time.is_some()
            };

            if trigger_release
                && release_timeout_still_applicable(
                    self.quiet_start.is_some(),
                    self.release_observed_time.is_some(),
                    gate_clear,
                )
            {
                if let Some(trigger) = self.trigger_time {
                    let limit = match self.scenario {
                        Scenario::Lease => self.device_state_lease_ms().unwrap_or(450) + 500,
                        Scenario::Stop => STOP_RELEASE_LIMIT_MS + 700,
                        Scenario::Blur => BLUR_RELEASE_LIMIT_MS + 700,
                        _ => 1_500,
                    };
                    if trigger.elapsed() > Duration::from_millis(limit) {
                        return Err(format!(
                            "{} release timeout after trigger",
                            self.scenario.as_str()
                        ));
                    }
                }
            }

            if release_done {
                self.validate_release_metrics()?;
                let now = Instant::now();
                self.quiet_start = Some(now);
                self.quiet_end = Some(now + Duration::from_millis(self.plan.quiet_ms));
                report_phase(self.report, "quiet");
                progress(&format!(
                    "release observed; entering {} ms quiet verification",
                    self.plan.quiet_ms
                ));
            } else if explicit_finish.is_none()
                && trigger_release
                && release_timeout_still_applicable(
                    self.quiet_start.is_some(),
                    self.release_observed_time.is_some(),
                    gate_clear,
                )
            {
                self.check_stop_and_blur_timeouts()?;
            }
            Ok(())
        }

        fn hold_first_up_marker(&self) -> Option<(Instant, f64)> {
            let target = target_input(self.scenario);
            self.report.events.iter().find_map(|event| {
                (event.kind == format!("{}Up", target.1)
                    && event.input.as_deref() == Some(target.0.as_str())
                    && event.accepted
                    && !event.ignored
                    && matches!(event.transition.as_str(), "up" | "release"))
                .then_some((event.at, event.offset_ms))
            })
        }

        fn verify_quiet(&mut self) -> Result<(), String> {
            let start = self.quiet_start.ok_or("quiet start missing")?;
            let end = self.quiet_end.ok_or("quiet end missing")?;
            let now = Instant::now();
            let blur_phase = self.scenario == Scenario::Blur;
            if blur_phase {
                self.monitor_blur_phase()?;
            } else {
                self.guard.check_now()?;
            }
            let keys = async_down_keys();
            let buttons = async_down_buttons();
            if !keys.is_empty() || !buttons.is_empty() {
                let reason = format!(
                    "input reappeared during post-release quiet: keys={keys:?} buttons={buttons:?}"
                );
                self.append_synthetic("physicalScan", false, "unexpected", &reason);
                return Err(reason);
            }
            let state = self
                .last_state
                .as_ref()
                .ok_or("worker state missing during quiet")?;
            let expected_stopped = matches!(
                self.scenario,
                Scenario::Lease | Scenario::Stop | Scenario::Blur
            );
            if expected_stopped && !state.stopped {
                return Err("worker is still running during quiet verification".into());
            }
            if !expected_stopped && state.stopped {
                return Err("worker stopped during quiet verification".into());
            }
            if now < end {
                return Ok(());
            }
            self.report.quiet_observed_ms = round_ms(now.saturating_duration_since(start));
            let release = self.report.hold.first_up_offset_ms.unwrap_or(f64::INFINITY);
            let post_release = self
                .report
                .events
                .iter()
                .filter(|event| {
                    event.offset_ms > release
                        && matches!(
                            event.kind.as_str(),
                            "keyDown" | "keyUp" | "buttonDown" | "buttonUp"
                        )
                })
                .count();
            let primary_events = self
                .report
                .events
                .iter()
                .filter(|event| {
                    event.window == "primary"
                        && matches!(
                            event.kind.as_str(),
                            "keyDown" | "keyUp" | "buttonDown" | "buttonUp"
                        )
                })
                .count();
            let secondary_events = self
                .report
                .events
                .iter()
                .filter(|event| {
                    event.window == "secondary"
                        && matches!(
                            event.kind.as_str(),
                            "keyDown" | "keyUp" | "buttonDown" | "buttonUp"
                        )
                })
                .count();
            if let Some(record) = self.report.blur.as_mut() {
                record.post_release_events = post_release;
                record.primary_events = primary_events;
                record.secondary_events = secondary_events;
                record.merged_events = primary_events + secondary_events;
            }
            self.complete = true;
            Ok(())
        }

        fn validate_release_metrics(&mut self) -> Result<(), String> {
            if self.scenario == Scenario::Blur {
                self.monitor_blur_phase()?;
            } else {
                self.guard.check_now()?;
            }
            let scenario = self.scenario;
            let up_offset = self.report.hold.first_up_offset_ms;
            let down_offset = self.report.hold.first_down_offset_ms;
            let native = down_offset
                .zip(up_offset)
                .and_then(|_| self.hold_native_duration());
            let observed = native.unwrap_or(-1);
            let target = target_input(scenario);
            let hold_target = self.plan.target_hold_ms.unwrap_or(0);
            let repress = self.report.hold.repress_count;
            self.report.hold.observed_native_ms = native;
            if native.is_some() {
                self.report.hold.observed_wall_ms =
                    Some(up_offset.unwrap_or(0.0) - down_offset.unwrap_or(0.0));
            }
            let early = match scenario {
                Scenario::Timed => {
                    observed >= 0 && early_hold_release(observed as u64, hold_target)
                }
                Scenario::Hold => {
                    let finish = self
                        .report
                        .actions
                        .iter()
                        .find(|action| action.label == "release-empty")
                        .and_then(|action| action.submitted_offset_ms);
                    match (up_offset, finish) {
                        (Some(up), Some(finish)) => up + (HOLD_EARLY_TOLERANCE_MS as f64) < finish,
                        _ => true,
                    }
                }
                Scenario::Lease | Scenario::Stop | Scenario::Blur => {
                    let trigger = self
                        .trigger_time
                        .zip(self.anchor)
                        .map(|(time, anchor)| round_ms(time.saturating_duration_since(anchor.at)));
                    match (up_offset, trigger) {
                        (Some(up), Some(trigger)) => {
                            up + (HOLD_EARLY_TOLERANCE_MS as f64) < trigger
                        }
                        _ => true,
                    }
                }
                Scenario::StateMouse => {
                    let finish = self
                        .report
                        .actions
                        .iter()
                        .find(|action| action.label == "release-empty")
                        .and_then(|action| action.submitted_offset_ms);
                    match (up_offset, finish) {
                        (Some(up), Some(finish)) => up + (HOLD_EARLY_TOLERANCE_MS as f64) < finish,
                        _ => true,
                    }
                }
            };
            let passed = match scenario {
                Scenario::Hold => {
                    observed >= 0
                        && observed as u64 >= self.plan.minimum_hold_ms
                        && !early
                        && repress == 0
                }
                Scenario::Timed => observed >= 0 && !early && repress == 0,
                _ => observed >= 0 && !early && repress == 0,
            };
            self.report.hold.early_release = early;
            self.report.hold.passed = passed;
            self.report.check(
                "target-hold",
                passed,
                format!(
                    "{} {}: native={}ms target={}ms minimum={}ms early={} repress={}",
                    target.1,
                    target.0,
                    observed,
                    hold_target,
                    self.plan.minimum_hold_ms,
                    early,
                    repress
                ),
            );
            if !passed {
                return Err(format!(
                    "held target verification failed for {}: observed {} ms, early={}, repress={}",
                    target.0, observed, early, repress
                ));
            }
            let release_latency = self
                .release_request_time
                .zip(self.release_observed_time)
                .map(|(request, up)| round_ms(up.saturating_duration_since(request)));
            self.report.release_latency_ms = release_latency;
            match scenario {
                Scenario::Hold | Scenario::StateMouse => {
                    if let Some(latency) = release_latency {
                        let passed = latency <= EXPLICIT_RELEASE_LIMIT_MS as f64;
                        self.report.check(
                            "explicit-empty-release-latency",
                            passed,
                            format!("{:.1} ms (limit {} ms)", latency, EXPLICIT_RELEASE_LIMIT_MS),
                        );
                        if !passed {
                            return Err(format!(
                                "explicit empty-state release was late: {:.1} ms",
                                latency
                            ));
                        }
                    }
                }
                Scenario::Lease => self.validate_lease_metrics()?,
                Scenario::Stop => self.validate_stop_metrics()?,
                Scenario::Blur => self.validate_blur_metrics()?,
                Scenario::Timed => {}
            }
            Ok(())
        }

        fn hold_native_duration(&self) -> Option<i64> {
            let target = target_input(self.scenario);
            let kind = target.1;
            let input = target.0;
            let down = self.report.events.iter().find(|event| {
                event.kind == format!("{kind}Down")
                    && event.input.as_deref() == Some(input.as_str())
                    && event.accepted
                    && !event.ignored
                    && event.transition == "down"
            })?;
            let up = self.report.events.iter().find(|event| {
                event.kind == format!("{kind}Up")
                    && event.input.as_deref() == Some(input.as_str())
                    && event.accepted
                    && !event.ignored
                    && matches!(event.transition.as_str(), "up" | "release")
            })?;
            Some(up.native_offset_ms? - down.native_offset_ms?)
        }

        fn validate_lease_metrics(&mut self) -> Result<(), String> {
            let release_offset = self
                .report
                .hold
                .first_up_offset_ms
                .ok_or("lease scenario did not observe target release")?;
            let async_clear_offset = self
                .anchor
                .zip(self.async_clear_time)
                .map(|(anchor, clear)| round_ms(clear.saturating_duration_since(anchor.at)))
                .ok_or("lease asynchronous clear time was not recorded")?;
            let (
                within_firmware,
                within_worker,
                within_async_from_renew,
                within_async_after_release,
                detail,
                clear_detail,
            ) = {
                let record = self.report.lease.as_mut().ok_or("lease record missing")?;
                if record.last_renew_start_offset_ms.is_none() {
                    return Err("lease scenario produced no renew_state call".into());
                }
                record.release_offset_ms = Some(release_offset);
                record.async_clear_offset_ms = Some(async_clear_offset);
                let last_start = record.last_renew_start_offset_ms.unwrap_or(0.0);
                let from_start = release_offset - last_start;
                let from_end = release_offset - record.last_renew_end_offset_ms.unwrap_or(0.0);
                let from_trigger = release_offset - record.trigger_offset_ms.unwrap_or(0.0);
                let async_from_last = async_clear_offset - last_start;
                let async_after_release = async_clear_offset - release_offset;
                record.release_from_last_renew_start_ms = Some(from_start);
                record.release_from_last_renew_end_ms = Some(from_end);
                record.release_from_stop_renew_ms = Some(from_trigger);
                record.async_clear_from_last_renew_start_ms = Some(async_from_last);
                record.async_clear_after_release_ms = Some(async_after_release);
                record.within_state_lease_margin = lease_release_within_limit(
                    from_start.max(0.0) as u64,
                    record.state_lease_limit_ms,
                );
                record.within_worker_freshness_margin =
                    from_start <= WORKER_FRESH_MS as f64 + LEASE_MARGIN_MS as f64;
                let (within_async_from_renew, within_async_after_release) =
                    lease_async_clear_checks(
                        async_from_last,
                        async_after_release,
                        record.worker_freshness_limit_ms,
                    );
                record.within_async_clear_from_last_renew = within_async_from_renew;
                record.within_async_clear_after_release = within_async_after_release;
                let detail = format!(
                    "lastRenewStart={:?} release={:.1}ms fromLastRenew={:.1}ms fromStop={:.1}ms limits(worker={}ms firmware={}ms)",
                    record.last_renew_start_offset_ms,
                    release_offset,
                    from_start,
                    from_trigger,
                    WORKER_FRESH_MS,
                    record.state_lease_limit_ms
                );
                let clear_detail = format!(
                    "asyncClear={:.1}ms lastRenewStart={:.1}ms fromLastRenew={:.1}ms release={:.1}ms afterRelease={:.1}ms limits(fromLastRenew={}ms afterRelease={}ms)",
                    async_clear_offset,
                    last_start,
                    async_from_last,
                    release_offset,
                    async_after_release,
                    record.worker_freshness_limit_ms + LEASE_MARGIN_MS,
                    record.async_clear_grace_ms
                );
                (
                    record.within_state_lease_margin,
                    record.within_worker_freshness_margin,
                    within_async_from_renew,
                    within_async_after_release,
                    detail,
                    clear_detail,
                )
            };
            let disabled = self.report.renewal.disabled_offset_ms;
            self.report.renewal.calls_after_disable = self
                .report
                .renewal
                .calls
                .iter()
                .filter(|call| disabled.is_some_and(|time| call.start_offset_ms > time))
                .count() as u64;
            self.report.check(
                "lease-release-within-firmware-lease",
                within_firmware,
                detail.clone(),
            );
            self.report.check(
                "lease-release-within-worker-freshness",
                within_worker,
                detail.as_str(),
            );
            self.report.check(
                "lease-no-renew-after-disable",
                self.report.renewal.calls_after_disable == 0,
                format!(
                    "{} calls after disable",
                    self.report.renewal.calls_after_disable
                ),
            );
            self.report.check(
                "lease-ui-heartbeat-continued",
                self.report.worker.ui_poll_count > 0,
                format!(
                    "{} UI polls, max gap {:.1} ms",
                    self.report.worker.ui_poll_count, self.report.worker.max_ui_poll_gap_ms
                ),
            );
            self.report.check(
                "lease-async-clear-from-last-renew",
                within_async_from_renew,
                clear_detail.clone(),
            );
            self.report.check(
                "lease-async-clear-after-release",
                within_async_after_release,
                clear_detail.as_str(),
            );
            if !within_firmware
                || !within_worker
                || !within_async_from_renew
                || !within_async_after_release
            {
                return Err(format!(
                    "lease release/async-clear exceeded required bounds: {detail}; {clear_detail}"
                ));
            }
            Ok(())
        }

        fn validate_stop_metrics(&mut self) -> Result<(), String> {
            let release = self
                .report
                .hold
                .first_up_offset_ms
                .ok_or("stop scenario did not observe target release")?;
            let sent = self.report.worker.final_sent;
            let latency = {
                let record = self.report.stop.as_mut().ok_or("stop record missing")?;
                record.release_offset_ms = Some(release);
                let call_offset = record.stop_call_offset_ms.unwrap_or(release);
                let latency = release - call_offset;
                record.release_latency_ms = Some(latency);
                latency
            };
            let passed = latency <= STOP_RELEASE_LIMIT_MS as f64;
            self.report.check(
                "stop-release-latency",
                passed,
                format!(
                    "{:.1} ms from Worker.stop() (limit {} ms)",
                    latency, STOP_RELEASE_LIMIT_MS
                ),
            );
            if !passed {
                return Err(format!("stop release was late: {:.1} ms", latency));
            }
            if sent == 0 {
                return Err("stop scenario did not complete the held-state action".into());
            }
            Ok(())
        }

        fn validate_blur_metrics(&mut self) -> Result<(), String> {
            let release = self
                .report
                .hold
                .first_up_offset_ms
                .ok_or("blur scenario did not observe target release")?;
            let primary_events = self
                .report
                .events
                .iter()
                .filter(|event| {
                    event.window == "primary"
                        && matches!(
                            event.kind.as_str(),
                            "keyDown" | "keyUp" | "buttonDown" | "buttonUp"
                        )
                })
                .count();
            let secondary_events = self
                .report
                .events
                .iter()
                .filter(|event| {
                    event.window == "secondary"
                        && matches!(
                            event.kind.as_str(),
                            "keyDown" | "keyUp" | "buttonDown" | "buttonUp"
                        )
                })
                .count();
            let merged_events = primary_events + secondary_events;
            let (
                latency,
                foreground_ok,
                release_ok,
                ownership_ok,
                foreground_hwnd,
                secondary_visible,
                foreground_latency,
            ) = {
                let record = self.report.blur.as_mut().ok_or("blur record missing")?;
                record.primary_events = primary_events;
                record.secondary_events = secondary_events;
                record.merged_events = merged_events;
                record.release_offset_ms = Some(release);
                let trigger = record.trigger_offset_ms.unwrap_or(release);
                let latency = release - trigger;
                record.release_latency_ms = Some(latency);
                let foreground_ok = record.foreground_is_owned_secondary
                    && record.secondary_visible
                    && record
                        .foreground_latency_ms
                        .is_some_and(|value| value <= BLUR_FOREGROUND_LIMIT_MS as f64);
                (
                    latency,
                    foreground_ok,
                    latency <= BLUR_RELEASE_LIMIT_MS as f64,
                    record.merged_events > 0,
                    record.foreground_hwnd.clone(),
                    record.secondary_visible,
                    record.foreground_latency_ms,
                )
            };
            self.report.check(
                "blur-owned-secondary-foreground",
                foreground_ok,
                format!(
                    "hwnd={} visible={} latency={:?}ms no forced focus API",
                    foreground_hwnd, secondary_visible, foreground_latency
                ),
            );
            self.report.check(
                "blur-release-latency",
                release_ok,
                format!(
                    "{:.1} ms from ShowWindow trigger (limit {} ms)",
                    latency, BLUR_RELEASE_LIMIT_MS
                ),
            );
            self.report.check(
                "blur-merged-window-evidence",
                ownership_ok && merged_events > 0,
                format!(
                    "primaryEvents={} secondaryEvents={} merged={}",
                    primary_events, secondary_events, merged_events
                ),
            );
            if !foreground_ok || !release_ok || !ownership_ok || merged_events == 0 {
                return Err("blur verification failed".into());
            }
            Ok(())
        }

        fn check_stop_and_blur_timeouts(&self) -> Result<(), String> {
            let Some(trigger) = self.trigger_time else {
                return Ok(());
            };
            let limit = match self.scenario {
                Scenario::Stop => STOP_RELEASE_LIMIT_MS + 600,
                Scenario::Blur => BLUR_RELEASE_LIMIT_MS + 600,
                _ => return Ok(()),
            };
            if trigger.elapsed() > Duration::from_millis(limit) {
                return Err(format!(
                    "{} failed to finish release and worker stop before timeout",
                    self.scenario.as_str()
                ));
            }
            Ok(())
        }

        fn device_state_lease_ms(&self) -> Option<u64> {
            self.report
                .device
                .as_ref()
                .map(|device| device.limits.state_lease_ms)
        }

        fn append_synthetic(&mut self, kind: &str, accepted: bool, transition: &str, reason: &str) {
            let at = Instant::now();
            let offset = match self.anchor {
                Some(anchor) => round_ms(at.saturating_duration_since(anchor.at)),
                None => round_ms(at.saturating_duration_since(self.run_started)),
            };
            let gap = self
                .cursor
                .prev_at
                .map(|previous| round_ms(at.saturating_duration_since(previous)))
                .unwrap_or(0.0);
            let seq = self.cursor.seq + 1;
            self.cursor.seq = seq;
            self.cursor.prev_at = Some(at);
            self.report.events.push(EventRecord {
                at,
                seq,
                offset_ms: offset,
                gap_ms: gap,
                native_offset_ms: None,
                native_gap_ms: None,
                window: "synthetic".into(),
                hwnd: "0x0".into(),
                message: 0,
                message_name: kind.into(),
                w_param: 0,
                l_param: 0,
                native_time_ms: None,
                ime_virtual_key: None,
                kind: kind.into(),
                input: None,
                transition: transition.into(),
                accepted,
                expected: accepted,
                ignored: false,
                auto_repeat: false,
                action_index: self.inflight.as_ref().map(|inflight| inflight.index as u8),
                reason: Some(reason.into()),
            });
        }
    }

    struct PadHost {
        instance: HMODULE,
        primary: HWND,
        secondary: HWND,
        initial_cursor: [i32; 2],
        primary_rect: RectPx,
        secondary_rect: RectPx,
    }

    impl PadHost {
        fn new() -> Result<Self, String> {
            CLOSING.store(false, Ordering::Release);
            RECORDING.store(false, Ordering::Release);
            ARMED.store(false, Ordering::Release);
            EMERGENCY.store(false, Ordering::Release);
            CLOSE_REQUESTED.store(false, Ordering::Release);
            PRIMARY_FOCUS_LOST.store(false, Ordering::Release);
            INTRUSION.store(false, Ordering::Release);
            PRIMARY_HWND.store(0, Ordering::Release);
            SECONDARY_HWND.store(0, Ordering::Release);
            clear_raw_queue();
            if !unsafe { FindWindowW(PRIMARY_CLASS, null()) }.is_null() {
                return Err("another state_check instance is already running".into());
            }
            let instance = unsafe { GetModuleHandleW(null()) };
            if instance.is_null() {
                return Err("GetModuleHandleW failed".into());
            }
            let cursor = physical_cursor()?;
            let work = monitor_work_rect(cursor)?;
            let (primary_rect, secondary_rect) = layout_windows(work, cursor)?;
            let wc = WNDCLASSW {
                lpfnWndProc: Some(window_proc),
                hInstance: instance,
                lpszClassName: PRIMARY_CLASS,
                hCursor: unsafe { LoadCursorW(null_mut(), IDC_ARROW) },
                ..Default::default()
            };
            if unsafe { RegisterClassW(&wc) } == 0 {
                return Err("RegisterClassW failed".into());
            }
            let primary = match create_pad_window(
                instance,
                PRIMARY_CLASS,
                w!("Meridian state check - private primary pad"),
                primary_rect,
                WindowRole::Primary,
                true,
            ) {
                Ok(hwnd) => hwnd,
                Err(error) => unsafe {
                    UnregisterClassW(PRIMARY_CLASS, instance);
                    return Err(error);
                },
            };
            if count_private_windows() > 1 {
                unsafe {
                    DestroyWindow(primary);
                    UnregisterClassW(PRIMARY_CLASS, instance);
                }
                return Err("another state_check instance is already running".into());
            }
            let secondary = match create_pad_window(
                instance,
                PRIMARY_CLASS,
                w!("Meridian state check - private blank secondary pad"),
                secondary_rect,
                WindowRole::Secondary,
                false,
            ) {
                Ok(hwnd) => hwnd,
                Err(error) => unsafe {
                    DestroyWindow(primary);
                    UnregisterClassW(PRIMARY_CLASS, instance);
                    return Err(error);
                },
            };
            PRIMARY_HWND.store(primary as usize, Ordering::Release);
            SECONDARY_HWND.store(secondary as usize, Ordering::Release);
            Ok(Self {
                instance,
                primary,
                secondary,
                initial_cursor: cursor,
                primary_rect,
                secondary_rect,
            })
        }
    }

    impl Drop for PadHost {
        fn drop(&mut self) {
            unsafe {
                CLOSING.store(true, Ordering::Release);
                RECORDING.store(false, Ordering::Release);
                ARMED.store(false, Ordering::Release);
                PRIMARY_HWND.store(0, Ordering::Release);
                SECONDARY_HWND.store(0, Ordering::Release);
                if !self.secondary.is_null() {
                    DestroyWindow(self.secondary);
                }
                if !self.primary.is_null() {
                    DestroyWindow(self.primary);
                }
                UnregisterClassW(PRIMARY_CLASS, self.instance);
            }
        }
    }

    fn create_pad_window(
        instance: HMODULE,
        class: *const u16,
        title: *const u16,
        rect: RectPx,
        role: WindowRole,
        visible: bool,
    ) -> Result<HWND, String> {
        let style = if visible {
            WS_POPUP | WS_VISIBLE
        } else {
            WS_POPUP
        };
        let hwnd = unsafe {
            CreateWindowExW(
                WS_EX_APPWINDOW,
                class,
                title,
                style,
                rect.left,
                rect.top,
                rect.width(),
                rect.height(),
                null_mut(),
                null_mut(),
                instance,
                role.tag() as usize as *const c_void,
            )
        };
        if hwnd.is_null() {
            return Err("CreateWindowExW failed".into());
        }
        if visible {
            unsafe {
                ShowWindow(hwnd, SW_SHOWNORMAL);
                UpdateWindow(hwnd);
            }
        }
        Ok(hwnd)
    }

    fn count_private_windows() -> usize {
        let mut count = 0usize;
        let mut previous = null_mut();
        loop {
            let found = unsafe { FindWindowExW(null_mut(), previous, PRIMARY_CLASS, null()) };
            if found.is_null() {
                break;
            }
            count += 1;
            previous = found;
            if count > 16 {
                break;
            }
        }
        count
    }

    struct LiveGuard {
        primary: usize,
        secondary: usize,
        pid: u32,
        birth: ProcessBirth,
        primary_thread: u32,
        secondary_thread: u32,
        primary_rect: RectPx,
        baseline: Mutex<Option<Baseline>>,
        active: AtomicBool,
    }

    impl LiveGuard {
        fn new(
            primary: usize,
            secondary: usize,
            pid: u32,
            birth: ProcessBirth,
            primary_thread: u32,
            secondary_thread: u32,
            primary_rect: RectPx,
        ) -> Self {
            Self {
                primary,
                secondary,
                pid,
                birth,
                primary_thread,
                secondary_thread,
                primary_rect,
                baseline: Mutex::new(None),
                active: AtomicBool::new(false),
            }
        }

        fn prepare_arm(&self) -> Result<Baseline, String> {
            self.check_resource_identity()?;
            let cursor = physical_cursor()?;
            let client = client_rect(self.primary as HWND)?;
            if client != self.primary_rect {
                return Err(format!(
                    "primary client changed from {:?} to {:?}",
                    self.primary_rect.as_array(),
                    client.as_array()
                ));
            }
            if !client.contains_with_margin(cursor, POINTER_EDGE_MARGIN) {
                return Err(format!(
                    "pointer {:?} must be inside the primary client {:?} with {} px margin",
                    cursor,
                    client.as_array(),
                    POINTER_EDGE_MARGIN
                ));
            }
            if unsafe { GetForegroundWindow() } != self.primary as HWND {
                return Err("primary window is not foreground at arm time".into());
            }
            verify_gui_focus(self.primary as HWND, WindowRole::Primary)?;
            hit_primary_client(self.primary as HWND, client, cursor)?;
            let keys = async_down_keys();
            let buttons = async_down_buttons();
            if !keys.is_empty() || !buttons.is_empty() {
                return Err(format!(
                    "keyboard or mouse must be neutral before arming: keys={keys:?} buttons={buttons:?}"
                ));
            }
            Ok(Baseline { cursor, client })
        }

        fn arm(&self, baseline: Baseline) -> Result<(), String> {
            *self.baseline.lock().map_err(|_| "baseline lock poisoned")? = Some(baseline);
            PRIMARY_FOCUS_LOST.store(false, Ordering::Release);
            INTRUSION.store(false, Ordering::Release);
            clear_raw_queue();
            ARMED.store(true, Ordering::Release);
            RECORDING.store(true, Ordering::Release);
            self.active.store(true, Ordering::Release);
            Ok(())
        }

        fn baseline(&self) -> Result<Baseline, String> {
            self.baseline
                .lock()
                .map_err(|_| "baseline lock poisoned".to_owned())?
                .ok_or_else(|| "baseline is not initialized".into())
        }

        fn live(&self) -> bool {
            if EMERGENCY.load(Ordering::Acquire)
                || CLOSE_REQUESTED.load(Ordering::Acquire)
                || INTRUSION.load(Ordering::Acquire)
                || PRIMARY_FOCUS_LOST.load(Ordering::Acquire)
            {
                return false;
            }
            if !self.active.load(Ordering::Acquire) {
                return true;
            }
            self.check_now().is_ok()
        }

        fn check_resource_identity(&self) -> Result<(), String> {
            if unsafe { GetCurrentProcessId() } != self.pid {
                return Err("process identity changed".into());
            }
            let birth = process_birth()?;
            if birth != self.birth {
                return Err("process creation time changed".into());
            }
            validate_window_identity(self.primary, PRIMARY_TAG, WindowRole::Primary)?;
            validate_window_identity(self.secondary, SECONDARY_TAG, WindowRole::Secondary)?;
            let primary_thread = window_thread(self.primary as HWND)?;
            let secondary_thread = window_thread(self.secondary as HWND)?;
            if primary_thread != self.primary_thread || secondary_thread != self.secondary_thread {
                return Err("window thread identity changed".into());
            }
            Ok(())
        }

        fn check_now(&self) -> Result<(), String> {
            self.check_resource_identity()?;
            if PRIMARY_FOCUS_LOST.load(Ordering::Acquire) {
                return Err("primary window lost foreground/activation".into());
            }
            let baseline = self.baseline()?;
            let client = client_rect(self.primary as HWND)?;
            if client != baseline.client || client != self.primary_rect {
                return Err("primary window moved, resized or was occluded".into());
            }
            if unsafe { GetForegroundWindow() } != self.primary as HWND {
                return Err("primary window is not foreground".into());
            }
            verify_gui_focus(self.primary as HWND, WindowRole::Primary)?;
            check_pointer_matches(baseline)?;
            hit_primary_client(self.primary as HWND, baseline.client, baseline.cursor)?;
            Ok(())
        }
    }

    fn validate_window_identity(
        hwnd_usize: usize,
        tag: isize,
        role: WindowRole,
    ) -> Result<(), String> {
        let hwnd = hwnd_usize as HWND;
        if hwnd.is_null() || unsafe { IsWindow(hwnd) } == 0 {
            return Err(format!("{} window is gone", role.as_str()));
        }
        let mut pid = 0u32;
        let thread = unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        if thread == 0 || pid != unsafe { GetCurrentProcessId() } {
            return Err(format!("{} window PID/thread mismatch", role.as_str()));
        }
        if unsafe { GetAncestor(hwnd, GA_ROOT) } != hwnd {
            return Err(format!("{} handle is not a root window", role.as_str()));
        }
        if unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) } != tag {
            return Err(format!("{} window instance tag mismatch", role.as_str()));
        }
        if role == WindowRole::Primary
            && (unsafe { IsWindowVisible(hwnd) } == 0 || unsafe { IsIconic(hwnd) } != 0)
        {
            return Err("primary window hidden or minimized".into());
        }
        Ok(())
    }

    fn verify_gui_focus(hwnd: HWND, role: WindowRole) -> Result<(), String> {
        let mut info = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        if unsafe { GetGUIThreadInfo(0, &mut info) } == 0 {
            return Err("GetGUIThreadInfo failed".into());
        }
        let flags = GUI_INMENUMODE | GUI_INMOVESIZE | GUI_POPUPMENUMODE | GUI_SYSTEMMENUMODE;
        if info.hwndActive != hwnd {
            return Err(format!("{} window is not the active window", role.as_str()));
        }
        if info.hwndFocus.is_null() || unsafe { GetAncestor(info.hwndFocus, GA_ROOT) } != hwnd {
            return Err(format!("focus is outside the {} window", role.as_str()));
        }
        if info.flags & flags != 0 {
            return Err("window is in menu, move or sizing mode".into());
        }
        if !info.hwndCapture.is_null() && unsafe { GetAncestor(info.hwndCapture, GA_ROOT) } != hwnd
        {
            return Err("mouse capture belongs to another window".into());
        }
        Ok(())
    }

    fn check_pointer_matches(baseline: Baseline) -> Result<(), String> {
        let cursor = physical_cursor()?;
        if cursor != baseline.cursor {
            return Err(format!(
                "pointer moved from {:?} to {:?}",
                baseline.cursor, cursor
            ));
        }
        if !baseline.client.contains(cursor) {
            return Err("pointer left the private primary client".into());
        }
        Ok(())
    }

    fn inspect_mouse_move(
        raw: &RawMessage,
        host: &PadHost,
        guard: &LiveGuard,
    ) -> Result<bool, String> {
        let client_point = match parse_raw_message(raw) {
            ParsedRaw::MouseMove { client_point } => client_point,
            _ => return Ok(false),
        };
        let baseline = guard.baseline()?;
        let mut screen = POINT {
            x: client_point[0],
            y: client_point[1],
        };
        let converted = raw.role == WindowRole::Primary
            && raw.hwnd == host.primary as usize
            && unsafe { ClientToScreen(host.primary, &mut screen) } != 0;
        let hit_is_primary = converted
            && unsafe {
                let hit = WindowFromPhysicalPoint(screen);
                !hit.is_null() && GetAncestor(hit, GA_ROOT) == host.primary
            };
        let physical = physical_cursor().unwrap_or([i32::MIN, i32::MIN]);
        let evidence = MouseMoveEvidence {
            role_is_primary: raw.role == WindowRole::Primary,
            client_point,
            client_origin: if converted {
                [screen.x - client_point[0], screen.y - client_point[1]]
            } else {
                [i32::MIN, i32::MIN]
            },
            baseline_cursor: baseline.cursor,
            physical_cursor: physical,
            hit_is_primary,
            baseline_in_client: baseline.client.contains(baseline.cursor),
        };
        if converted
            && screen.x == baseline.cursor[0]
            && screen.y == baseline.cursor[1]
            && stationary_mouse_move_allowed(&evidence)
        {
            Ok(true)
        } else {
            Err(format!(
                "WM_MOUSEMOVE displaced or outside owned client: client={client_point:?} screen=({}, {}) baseline={:?} physical={:?} hitPrimary={}",
                screen.x, screen.y, baseline.cursor, physical, hit_is_primary
            ))
        }
    }

    fn hit_primary_client(hwnd: HWND, client: RectPx, cursor: [i32; 2]) -> Result<(), String> {
        if !client.contains(cursor) {
            return Err("pointer is outside primary client".into());
        }
        let hit = unsafe {
            WindowFromPhysicalPoint(POINT {
                x: cursor[0],
                y: cursor[1],
            })
        };
        if hit.is_null() || unsafe { GetAncestor(hit, GA_ROOT) } != hwnd {
            return Err("pointer is covered by another window".into());
        }
        Ok(())
    }

    fn cleanup_runtime(
        worker: &Worker,
        host: &PadHost,
        guard: &Arc<LiveGuard>,
        policy: &mut InputPolicy,
        report: &mut Report,
        success: bool,
    ) -> Result<(), String> {
        let started = Instant::now();
        report.cleanup.started = true;
        if !success {
            policy.begin_release_only();
        }
        let mut stop_requested = report.worker.stop_requested_by_tool;
        if !worker.stopped() {
            worker.stop();
            report.worker.stop_requested_by_tool = true;
            stop_requested = true;
        }
        let mut observed_stopped = false;
        let mut extra_inputs = 0usize;
        let mut cursor = EventCursor {
            seq: report
                .events
                .iter()
                .map(|event| event.seq)
                .max()
                .unwrap_or(0),
            prev_at: None,
            prev_native_ms: None,
        };
        let deadline = started + Duration::from_millis(CLEANUP_TIMEOUT_MS);
        loop {
            pump_messages();
            for raw in take_raw_queue() {
                let parsed = parse_raw_message(&raw);
                let accepted = match &parsed {
                    ParsedRaw::KeyDown {
                        name,
                        auto_repeat,
                        flags_valid,
                    } if *flags_valid => policy.on_key_down(name, *auto_repeat).accepted(),
                    ParsedRaw::KeyUp { name, flags_valid } if *flags_valid => {
                        policy.on_key_up(name).accepted()
                    }
                    ParsedRaw::ButtonDown { name } => policy.on_button_down(name).accepted(),
                    ParsedRaw::ButtonUp { name } => policy.on_button_up(name).accepted(),
                    ParsedRaw::MouseMove { .. } => {
                        inspect_mouse_move(&raw, host, guard).unwrap_or_default()
                    }
                    _ => false,
                };
                if !accepted && !matches!(parsed, ParsedRaw::Control(_)) {
                    extra_inputs += 1;
                }
                append_event(
                    report,
                    &mut cursor,
                    None,
                    started,
                    &raw,
                    &parsed,
                    None,
                    None,
                    accepted,
                    (!accepted).then(|| "event observed during cleanup".into()),
                );
            }
            let state = worker
                .poll()
                .map_err(|error| format!("worker poll during cleanup failed: {error}"))?;
            update_worker_record(report, &state);
            if state.stopped {
                observed_stopped = true;
            }
            let keys = async_down_keys();
            let buttons = async_down_buttons();
            if keys.is_empty() && buttons.is_empty() && observed_stopped {
                break;
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(2));
        }
        let final_keys = async_down_keys();
        let final_buttons = async_down_buttons();
        let all_up = final_keys.is_empty() && final_buttons.is_empty();
        report.cleanup.worker_stop_requested = stop_requested;
        report.cleanup.worker_stopped = observed_stopped;
        report.cleanup.all_inputs_up = all_up;
        report.cleanup.cleanup_ms = round_ms(started.elapsed());
        report.cleanup.extra_inputs_during_cleanup = extra_inputs;
        report.cleanup.timed_out = started.elapsed() >= Duration::from_millis(CLEANUP_TIMEOUT_MS);
        report.cleanup.final_async_keys = final_keys.iter().cloned().collect();
        report.cleanup.final_async_buttons = final_buttons.iter().cloned().collect();
        report.check(
            "cleanup-all-inputs-up",
            all_up,
            format!(
                "keys={:?} buttons={:?}",
                report.cleanup.final_async_keys, report.cleanup.final_async_buttons
            ),
        );
        report.check(
            "cleanup-worker-stopped",
            report.cleanup.worker_stopped,
            format!(
                "stopRequested={} cleanup={:.1}ms",
                stop_requested, report.cleanup.cleanup_ms
            ),
        );
        if !all_up {
            return Err("inputs were still down after cleanup timeout".into());
        }
        if !report.cleanup.worker_stopped {
            return Err("worker did not stop within cleanup timeout".into());
        }
        report.check(
            "cleanup-no-extra-input",
            extra_inputs == 0,
            format!("{} rejected input events during cleanup", extra_inputs),
        );
        if success && extra_inputs != 0 {
            return Err("unexpected input was observed during cleanup".into());
        }
        Ok(())
    }

    fn update_worker_record(report: &mut Report, state: &WorkerState) {
        report.worker.final_message = state.message.clone();
        report.worker.final_heartbeat = state.heartbeat;
        report.worker.final_sent = state.sent;
        report.worker.observed_stopped = state.stopped;
    }

    fn summarize_action(
        report: &mut Report,
        index: usize,
        completed_at: Instant,
        anchor: Option<Anchor>,
    ) {
        let mut down = None;
        let mut up = None;
        let mut seen = 0;
        let mut repeats = 0;
        for event in &report.events {
            if event.action_index != Some(index as u8) {
                continue;
            }
            seen += 1;
            if event.ignored {
                repeats += 1;
            }
            if !event.accepted || event.ignored {
                continue;
            }
            if (event.kind == "keyDown" || event.kind == "buttonDown") && event.transition == "down"
            {
                down = Some(event);
            }
            if (event.kind == "keyUp" || event.kind == "buttonUp")
                && matches!(event.transition.as_str(), "up" | "release")
            {
                up = Some(event);
            }
        }
        let record = &mut report.actions[index];
        record.events_seen = seen;
        record.auto_repeats_ignored = repeats;
        record.observed_down_offset_ms = down.map(|event| event.offset_ms);
        record.observed_up_offset_ms = up.map(|event| event.offset_ms);
        record.observed_hold_native_ms = down
            .zip(up)
            .and_then(|(down, up)| Some(up.native_offset_ms? - down.native_offset_ms?));
        record.observed_hold_wall_ms = down.zip(up).map(|(down, up)| up.offset_ms - down.offset_ms);
        record.completed_offset_ms = Some(match anchor {
            Some(anchor) => round_ms(completed_at.saturating_duration_since(anchor.at)),
            None => 0.0,
        });
    }

    fn action_kind(action: &Action) -> &'static str {
        match action {
            Action::Key { .. } => "keyTap",
            Action::Click { .. } => "mouseClick",
            Action::Stroke(_) => "stroke",
            Action::State { .. } => "state",
        }
    }

    fn target_input(scenario: Scenario) -> (String, String) {
        match scenario {
            Scenario::StateMouse => ("left".into(), "button".into()),
            Scenario::Timed => ("KeyX".into(), "key".into()),
            _ => ("ArrowRight".into(), "key".into()),
        }
    }

    enum ParsedRaw {
        KeyDown {
            name: String,
            auto_repeat: bool,
            flags_valid: bool,
        },
        KeyUp {
            name: String,
            flags_valid: bool,
        },
        ButtonDown {
            name: String,
        },
        ButtonUp {
            name: String,
        },
        MouseMove {
            client_point: [i32; 2],
        },
        Other {
            reason: String,
        },
        Control(&'static str),
    }

    fn parse_raw_message(raw: &RawMessage) -> ParsedRaw {
        match raw.msg {
            WM_KEYDOWN | WM_SYSKEYDOWN => {
                let disposition = key_down_disposition(raw.l as u64);
                let reported = (raw.w & 0xff) as u32;
                let resolved =
                    resolved_virtual_key(reported, true, raw.ime_virtual_key.map(u32::from))
                        .unwrap_or_else(|_| raw.ime_virtual_key.map(u32::from).unwrap_or(reported));
                ParsedRaw::KeyDown {
                    name: vk_name(resolved),
                    auto_repeat: disposition == DownDisposition::Repeat,
                    flags_valid: disposition != DownDisposition::Invalid,
                }
            }
            WM_KEYUP | WM_SYSKEYUP => {
                let reported = (raw.w & 0xff) as u32;
                let resolved =
                    resolved_virtual_key(reported, true, raw.ime_virtual_key.map(u32::from))
                        .unwrap_or_else(|_| raw.ime_virtual_key.map(u32::from).unwrap_or(reported));
                ParsedRaw::KeyUp {
                    name: vk_name(resolved),
                    flags_valid: key_up_flags_valid(raw.l as u64),
                }
            }
            WM_LBUTTONDOWN => ParsedRaw::ButtonDown {
                name: "left".into(),
            },
            WM_LBUTTONUP => ParsedRaw::ButtonUp {
                name: "left".into(),
            },
            WM_RBUTTONDOWN => ParsedRaw::ButtonDown {
                name: "right".into(),
            },
            WM_RBUTTONUP => ParsedRaw::ButtonUp {
                name: "right".into(),
            },
            WM_MBUTTONDOWN => ParsedRaw::ButtonDown {
                name: "middle".into(),
            },
            WM_MBUTTONUP => ParsedRaw::ButtonUp {
                name: "middle".into(),
            },
            WM_XBUTTONDOWN | WM_XBUTTONUP => {
                let high = ((raw.w >> 16) & 0xffff) as u16;
                let name = if high == XBUTTON1 {
                    "back"
                } else if high == XBUTTON2 {
                    "forward"
                } else {
                    "xbutton"
                };
                if raw.msg == WM_XBUTTONDOWN {
                    ParsedRaw::ButtonDown { name: name.into() }
                } else {
                    ParsedRaw::ButtonUp { name: name.into() }
                }
            }
            WM_MOUSEMOVE => ParsedRaw::MouseMove {
                client_point: [
                    (raw.l & 0xffff) as u16 as i16 as i32,
                    ((raw.l >> 16) & 0xffff) as u16 as i16 as i32,
                ],
            },
            WM_MOUSEWHEEL | WM_MOUSEHWHEEL => ParsedRaw::Other {
                reason: format!("mouse wheel message {}", message_name(raw.msg)),
            },
            WM_CAPTURECHANGED => ParsedRaw::Other {
                reason: "mouse capture changed during armed test".into(),
            },
            WM_CLOSE => ParsedRaw::Control("WM_CLOSE"),
            WM_KILLFOCUS => ParsedRaw::Control("WM_KILLFOCUS"),
            WM_ACTIVATE => ParsedRaw::Control("WM_ACTIVATE"),
            _ => ParsedRaw::Other {
                reason: format!("unexpected message {}", message_name(raw.msg)),
            },
        }
    }

    fn control_name(parsed: &ParsedRaw) -> &'static str {
        match parsed {
            ParsedRaw::Control(name) => name,
            _ => "control",
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn append_event(
        report: &mut Report,
        cursor: &mut EventCursor,
        anchor: Option<Anchor>,
        run_started: Instant,
        raw: &RawMessage,
        parsed: &ParsedRaw,
        decision: Option<&GateDecision>,
        action_index: Option<u8>,
        accepted: bool,
        reason: Option<String>,
    ) {
        let seq = cursor.seq + 1;
        cursor.seq = seq;
        let gap = cursor
            .prev_at
            .map(|previous| round_ms(raw.at.saturating_duration_since(previous)))
            .unwrap_or(0.0);
        let native_gap = cursor
            .prev_native_ms
            .map(|previous| raw.native_ms.wrapping_sub(previous));
        cursor.prev_at = Some(raw.at);
        cursor.prev_native_ms = Some(raw.native_ms);
        let offset = match anchor {
            Some(anchor) => raw.at.saturating_duration_since(anchor.at),
            None => raw.at.saturating_duration_since(run_started),
        };
        let native_offset =
            anchor.map(|anchor| raw.native_ms.wrapping_sub(anchor.native_ms) as i64);
        let (kind, input, transition, auto_repeat) = match parsed {
            ParsedRaw::KeyDown {
                name,
                auto_repeat,
                flags_valid,
            } => (
                "keyDown",
                Some(name.clone()),
                if !flags_valid {
                    "invalid"
                } else if *auto_repeat {
                    "repeat"
                } else {
                    "down"
                },
                *auto_repeat,
            ),
            ParsedRaw::KeyUp { name, flags_valid } => (
                "keyUp",
                Some(name.clone()),
                if *flags_valid { "up" } else { "invalid" },
                false,
            ),
            ParsedRaw::ButtonDown { name } => ("buttonDown", Some(name.clone()), "down", false),
            ParsedRaw::ButtonUp { name } => ("buttonUp", Some(name.clone()), "up", false),
            ParsedRaw::MouseMove { .. } => ("mouseMove", None, "move", false),
            ParsedRaw::Other { .. } => ("other", None, "other", false),
            ParsedRaw::Control(_) => ("control", None, "control", false),
        };
        let effective_transition = match decision {
            Some(GateDecision::Release) => "release",
            Some(GateDecision::AutoRepeatIgnored) => "repeat",
            Some(GateDecision::IgnoredStationaryMouseMove) => "stationary",
            Some(GateDecision::Reject(_)) => "rejected",
            _ => transition,
        };
        let ignored = matches!(
            decision,
            Some(GateDecision::AutoRepeatIgnored | GateDecision::IgnoredStationaryMouseMove)
        );
        report.events.push(EventRecord {
            at: raw.at,
            seq,
            offset_ms: round_ms(offset),
            gap_ms: gap,
            native_offset_ms: native_offset,
            native_gap_ms: native_gap,
            window: raw.role.as_str().into(),
            hwnd: hex_handle(raw.hwnd),
            message: raw.msg,
            message_name: message_name(raw.msg).into(),
            w_param: raw.w as u64,
            l_param: raw.l as i64,
            native_time_ms: Some(raw.native_ms),
            ime_virtual_key: raw.ime_virtual_key,
            kind: kind.into(),
            input,
            transition: effective_transition.into(),
            accepted,
            expected: accepted && !ignored,
            ignored,
            auto_repeat,
            action_index,
            reason,
        });
    }

    fn message_name(message: u32) -> &'static str {
        match message {
            WM_KEYDOWN => "WM_KEYDOWN",
            WM_KEYUP => "WM_KEYUP",
            WM_SYSKEYDOWN => "WM_SYSKEYDOWN",
            WM_SYSKEYUP => "WM_SYSKEYUP",
            WM_LBUTTONDOWN => "WM_LBUTTONDOWN",
            WM_LBUTTONUP => "WM_LBUTTONUP",
            WM_RBUTTONDOWN => "WM_RBUTTONDOWN",
            WM_RBUTTONUP => "WM_RBUTTONUP",
            WM_MBUTTONDOWN => "WM_MBUTTONDOWN",
            WM_MBUTTONUP => "WM_MBUTTONUP",
            WM_XBUTTONDOWN => "WM_XBUTTONDOWN",
            WM_XBUTTONUP => "WM_XBUTTONUP",
            WM_MOUSEMOVE => "WM_MOUSEMOVE",
            WM_MOUSEWHEEL => "WM_MOUSEWHEEL",
            WM_MOUSEHWHEEL => "WM_MOUSEHWHEEL",
            WM_CAPTURECHANGED => "WM_CAPTURECHANGED",
            WM_CLOSE => "WM_CLOSE",
            WM_KILLFOCUS => "WM_KILLFOCUS",
            WM_ACTIVATE => "WM_ACTIVATE",
            _ => "WM_OTHER",
        }
    }

    fn vk_name(vk: u32) -> String {
        match vk {
            0x08 => "Backspace".into(),
            0x09 => "Tab".into(),
            0x0d => "Enter".into(),
            0x10 => "Shift".into(),
            0x11 => "Control".into(),
            0x12 => "Alt".into(),
            0x1b => "Escape".into(),
            0x20 => "Space".into(),
            0x21 => "PageUp".into(),
            0x22 => "PageDown".into(),
            0x23 => "End".into(),
            0x24 => "Home".into(),
            0x25 => "ArrowLeft".into(),
            0x26 => "ArrowUp".into(),
            0x27 => "ArrowRight".into(),
            0x28 => "ArrowDown".into(),
            0x2e => "Delete".into(),
            0x41..=0x5a => format!("Key{}", char::from_u32(vk).unwrap_or('?')),
            0x30..=0x39 => format!("Digit{}", char::from_u32(vk).unwrap_or('?')),
            0x60..=0x69 => format!("Numpad{}", vk - 0x60),
            0x70..=0x87 => format!("F{}", vk - 0x6f),
            _ => format!("VK_0x{vk:02X}"),
        }
    }

    fn vk_for_name(name: &str) -> Option<u16> {
        match name {
            "Backspace" => Some(0x08),
            "Tab" => Some(0x09),
            "Enter" => Some(0x0d),
            "Escape" => Some(0x1b),
            "Space" => Some(0x20),
            "PageUp" => Some(0x21),
            "PageDown" => Some(0x22),
            "End" => Some(0x23),
            "Home" => Some(0x24),
            "ArrowLeft" => Some(0x25),
            "ArrowUp" => Some(0x26),
            "ArrowRight" => Some(0x27),
            "ArrowDown" => Some(0x28),
            "Delete" => Some(0x2e),
            _ if name.starts_with("Key") && name.len() == 4 => {
                let ch = name.as_bytes()[3];
                ch.is_ascii_uppercase().then_some(ch as u16)
            }
            _ if name.starts_with("Digit") && name.len() == 6 => {
                let ch = name.as_bytes()[5];
                ch.is_ascii_digit().then_some(ch as u16)
            }
            _ => None,
        }
    }

    fn async_down_keys() -> BTreeSet<String> {
        let mut down = BTreeSet::new();
        for vk in 0x08u16..=0xfe {
            if unsafe { GetAsyncKeyState(i32::from(vk)) } < 0 {
                down.insert(vk_name(u32::from(vk)));
            }
        }
        down
    }

    fn async_down_buttons() -> BTreeSet<String> {
        let mut down = BTreeSet::new();
        for (vk, name) in [
            (VK_LBUTTON, "left"),
            (VK_RBUTTON, "right"),
            (VK_MBUTTON, "middle"),
            (VK_XBUTTON1, "back"),
            (VK_XBUTTON2, "forward"),
        ] {
            let state = unsafe { GetAsyncKeyState(i32::from(vk)) };
            if state < 0 {
                down.insert(name.to_owned());
            }
        }
        down
    }

    fn token_physically_down(name: &str, kind: &str) -> bool {
        if kind == "button" {
            let vk = match name {
                "left" => VK_LBUTTON,
                "right" => VK_RBUTTON,
                "middle" => VK_MBUTTON,
                "back" => VK_XBUTTON1,
                "forward" => VK_XBUTTON2,
                _ => return false,
            };
            let state = unsafe { GetAsyncKeyState(i32::from(vk)) };
            state < 0
        } else {
            let Some(vk) = vk_for_name(name) else {
                return false;
            };
            let state = unsafe { GetAsyncKeyState(i32::from(vk)) };
            state < 0
        }
    }

    fn set_dpi_awareness() -> Result<(), String> {
        if unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) }
            .is_null()
        {
            return Err("SetThreadDpiAwarenessContext failed".into());
        }
        Ok(())
    }

    fn monitor_work_rect(cursor: [i32; 2]) -> Result<RectPx, String> {
        let monitor = unsafe {
            MonitorFromPoint(
                POINT {
                    x: cursor[0],
                    y: cursor[1],
                },
                MONITOR_DEFAULTTONEAREST,
            )
        };
        if monitor.is_null() {
            return Err("MonitorFromPoint failed".into());
        }
        let mut info = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if unsafe { GetMonitorInfoW(monitor, &mut info) } == 0 {
            return Err("GetMonitorInfoW failed".into());
        }
        Ok(RectPx {
            left: info.rcWork.left,
            top: info.rcWork.top,
            right: info.rcWork.right,
            bottom: info.rcWork.bottom,
        })
    }

    fn layout_windows(work: RectPx, cursor: [i32; 2]) -> Result<(RectPx, RectPx), String> {
        if !work.contains(cursor) {
            return Err("cursor is outside the nearest monitor work area".into());
        }
        let widths = [520, 420, 340, 260, 200];
        let heights = [240, 200, 160, 130];
        let sec_sizes = [(360, 190), (280, 170), (220, 150), (180, 130)];
        let mut best: Option<(i64, RectPx, RectPx)> = None;
        for pw in widths {
            if pw > work.width() - 2 || pw < 180 {
                continue;
            }
            for ph in heights {
                if ph > work.height() - 2 || ph < 120 {
                    continue;
                }
                let x_candidates = [
                    work.left + (work.width() - pw) / 2,
                    (cursor[0] - pw / 2).clamp(work.left, work.right - pw),
                    (cursor[0] - 32).clamp(work.left, work.right - pw),
                    (cursor[0] - pw + 32).clamp(work.left, work.right - pw),
                    work.left,
                    work.right - pw,
                ];
                let y_candidates = [
                    work.top + (work.height() - ph) / 2,
                    (cursor[1] - ph / 2).clamp(work.top, work.bottom - ph),
                    (cursor[1] - 32).clamp(work.top, work.bottom - ph),
                    (cursor[1] - ph + 32).clamp(work.top, work.bottom - ph),
                ];
                for left in x_candidates {
                    for top in y_candidates {
                        let primary = RectPx {
                            left,
                            top,
                            right: left + pw,
                            bottom: top + ph,
                        };
                        if !work.contains_rect(primary)
                            || !primary.contains_with_margin(cursor, POINTER_EDGE_MARGIN)
                        {
                            continue;
                        }
                        for (sw, sh) in sec_sizes {
                            if sw > work.width() - 2 || sh > work.height() - 2 {
                                continue;
                            }
                            let positions = [
                                (primary.right + 12, primary.top),
                                (primary.left - 12 - sw, primary.top),
                                (primary.left, primary.bottom + 12),
                                (primary.left, primary.top - 12 - sh),
                            ];
                            for (sx, sy) in positions {
                                let secondary = RectPx {
                                    left: sx,
                                    top: sy,
                                    right: sx + sw,
                                    bottom: sy + sh,
                                };
                                if !work.contains_rect(secondary)
                                    || secondary.intersects_with_gap(primary, 8)
                                {
                                    continue;
                                }
                                let score = i64::from(sw) * i64::from(sh) * 8
                                    + i64::from(pw.min(520)) * i64::from(ph.min(240));
                                if best.as_ref().is_none_or(|(old, _, _)| score > *old) {
                                    best = Some((score, primary, secondary));
                                }
                            }
                        }
                    }
                }
            }
        }
        best.map(|(_, primary, secondary)| (primary, secondary))
            .ok_or("monitor work area is too small for two non-overlapping private windows".into())
    }

    impl RectPx {
        fn contains_rect(self, other: RectPx) -> bool {
            other.left >= self.left
                && other.top >= self.top
                && other.right <= self.right
                && other.bottom <= self.bottom
                && other.left < other.right
                && other.top < other.bottom
        }

        fn intersects_with_gap(self, other: RectPx, gap: i32) -> bool {
            !(self.right + gap <= other.left
                || other.right + gap <= self.left
                || self.bottom + gap <= other.top
                || other.bottom + gap <= self.top)
        }

        fn as_array(self) -> [i32; 4] {
            [self.left, self.top, self.right, self.bottom]
        }
    }

    fn client_rect(hwnd: HWND) -> Result<RectPx, String> {
        let mut rect = RECT::default();
        let mut origin = POINT::default();
        if unsafe { GetClientRect(hwnd, &mut rect) == 0 || ClientToScreen(hwnd, &mut origin) == 0 }
        {
            return Err("cannot read target client rect".into());
        }
        Ok(RectPx {
            left: origin.x,
            top: origin.y,
            right: origin.x + rect.right,
            bottom: origin.y + rect.bottom,
        })
    }

    fn physical_cursor() -> Result<[i32; 2], String> {
        let mut point = POINT::default();
        if unsafe { GetPhysicalCursorPos(&mut point) } == 0 {
            return Err("GetPhysicalCursorPos failed".into());
        }
        Ok([point.x, point.y])
    }

    fn window_thread(hwnd: HWND) -> Result<u32, String> {
        let mut pid = 0u32;
        let thread = unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        if thread == 0 || pid != unsafe { GetCurrentProcessId() } {
            return Err("window does not belong to this process".into());
        }
        Ok(thread)
    }

    fn process_birth() -> Result<ProcessBirth, String> {
        let mut times = [FILETIME::default(); 4];
        let ptr = times.as_mut_ptr();
        if unsafe { GetProcessTimes(GetCurrentProcess(), ptr, ptr.add(1), ptr.add(2), ptr.add(3)) }
            == 0
        {
            return Err("GetProcessTimes failed for creation time".into());
        }
        Ok(ProcessBirth {
            low: times[0].dwLowDateTime,
            high: times[0].dwHighDateTime,
        })
    }

    fn process_cpu_ticks() -> Option<(u64, u64)> {
        let mut times = [FILETIME::default(); 4];
        let ptr = times.as_mut_ptr();
        if unsafe { GetProcessTimes(GetCurrentProcess(), ptr, ptr.add(1), ptr.add(2), ptr.add(3)) }
            == 0
        {
            return None;
        }
        let ticks = |value: FILETIME| {
            (u64::from(value.dwHighDateTime) << 32) | u64::from(value.dwLowDateTime)
        };
        Some((ticks(times[3]), ticks(times[2])))
    }

    fn cpu_record(start: Option<(u64, u64)>, end: (u64, u64), elapsed: Duration) -> CpuRecord {
        let start = start.unwrap_or(end);
        let user_ms = (end.0.saturating_sub(start.0) as f64) / 10_000.0;
        let kernel_ms = (end.1.saturating_sub(start.1) as f64) / 10_000.0;
        let total_ms = user_ms + kernel_ms;
        let elapsed_ms = elapsed.as_secs_f64() * 1000.0;
        CpuRecord {
            user_ms: round2(user_ms),
            kernel_ms: round2(kernel_ms),
            total_ms: round2(total_ms),
            percent_one_core: if elapsed_ms > 0.0 {
                round2(total_ms / elapsed_ms * 100.0)
            } else {
                0.0
            },
        }
    }

    fn pump_messages() {
        unsafe {
            let mut message = MSG::default();
            while PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) != 0 {
                let process_key = message.wParam == usize::from(VK_PROCESSKEY)
                    && matches!(
                        message.message,
                        WM_KEYDOWN | WM_SYSKEYDOWN | WM_KEYUP | WM_SYSKEYUP
                    );
                if process_key && owned_role(message.hwnd).is_some() {
                    let resolved = ImmGetVirtualKey(message.hwnd) as u16;
                    IME_OVERRIDE_VK.store(u32::from(resolved), Ordering::Release);
                    IME_OVERRIDE_ACTIVE.store(true, Ordering::Release);
                    DispatchMessageW(&message);
                    IME_OVERRIDE_ACTIVE.store(false, Ordering::Release);
                    continue;
                }
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
    }

    fn owned_role(hwnd: HWND) -> Option<WindowRole> {
        let value = hwnd as usize;
        if value == 0
            || unsafe { IsWindow(hwnd) } == 0
            || unsafe { GetAncestor(hwnd, GA_ROOT) } != hwnd
        {
            return None;
        }
        let mut pid = 0u32;
        if unsafe { GetWindowThreadProcessId(hwnd, &mut pid) } == 0
            || pid != unsafe { GetCurrentProcessId() }
        {
            return None;
        }
        let tag = unsafe { GetWindowLongPtrW(hwnd, GWLP_USERDATA) };
        if tag == PRIMARY_TAG && value == PRIMARY_HWND.load(Ordering::Acquire) {
            Some(WindowRole::Primary)
        } else if tag == SECONDARY_TAG && value == SECONDARY_HWND.load(Ordering::Acquire) {
            Some(WindowRole::Secondary)
        } else {
            None
        }
    }

    fn take_ime_override() -> Option<u16> {
        if IME_OVERRIDE_ACTIVE.swap(false, Ordering::AcqRel) {
            Some(IME_OVERRIDE_VK.load(Ordering::Acquire) as u16)
        } else {
            None
        }
    }

    fn clear_raw_queue() {
        if let Ok(mut queue) = EVENTS.lock() {
            queue.clear();
        }
    }

    fn take_raw_queue() -> Vec<RawMessage> {
        EVENTS
            .lock()
            .map(|mut queue| std::mem::take(&mut *queue))
            .unwrap_or_default()
    }

    fn push_raw(message: RawMessage) {
        if RECORDING.load(Ordering::Acquire) {
            if let Ok(mut queue) = EVENTS.lock() {
                queue.push(message);
            }
        }
    }

    unsafe extern "system" fn window_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
        if msg == WM_NCCREATE {
            let create = &*(l as *const CREATESTRUCTW);
            let role = if create.lpCreateParams as usize == PRIMARY_TAG as usize {
                PRIMARY_TAG
            } else if create.lpCreateParams as usize == SECONDARY_TAG as usize {
                SECONDARY_TAG
            } else {
                0
            };
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, role);
            return DefWindowProcW(hwnd, msg, w, l);
        }
        let tag = GetWindowLongPtrW(hwnd, GWLP_USERDATA);
        let role = if tag == PRIMARY_TAG {
            Some(WindowRole::Primary)
        } else if tag == SECONDARY_TAG {
            Some(WindowRole::Secondary)
        } else {
            None
        };
        if msg == WM_PAINT {
            paint_window(hwnd, role.unwrap_or(WindowRole::Primary));
            return 0;
        }
        if msg == WM_ERASEBKGND {
            return 1;
        }
        if msg == WM_CLOSE {
            if !CLOSING.load(Ordering::Acquire) {
                CLOSE_REQUESTED.store(true, Ordering::Release);
                if let Some(role) = role {
                    maybe_push(hwnd, role, msg, w, l, None);
                }
            }
            return 0;
        }
        if msg == WM_DESTROY {
            if !CLOSING.load(Ordering::Acquire) && tag == PRIMARY_TAG {
                CLOSE_REQUESTED.store(true, Ordering::Release);
            }
            return 0;
        }
        if let Some(role) = role {
            match msg {
                WM_ACTIVATE => {
                    if role == WindowRole::Primary
                        && (w & 0xffff) as u32 == WA_INACTIVE
                        && ARMED.load(Ordering::Acquire)
                    {
                        PRIMARY_FOCUS_LOST.store(true, Ordering::Release);
                    }
                    maybe_push(hwnd, role, msg, w, l, None);
                    return DefWindowProcW(hwnd, msg, w, l);
                }
                WM_KILLFOCUS => {
                    if role == WindowRole::Primary && ARMED.load(Ordering::Acquire) {
                        PRIMARY_FOCUS_LOST.store(true, Ordering::Release);
                    }
                    maybe_push(hwnd, role, msg, w, l, None);
                    return DefWindowProcW(hwnd, msg, w, l);
                }
                WM_KEYDOWN | WM_SYSKEYDOWN => {
                    let ime = take_ime_override();
                    let virtual_key = ime.unwrap_or((w & 0xff) as u16);
                    if virtual_key == VK_ESCAPE {
                        EMERGENCY.store(true, Ordering::Release);
                    }
                    maybe_push(hwnd, role, msg, w, l, ime);
                    return 0;
                }
                WM_KEYUP | WM_SYSKEYUP => {
                    let ime = take_ime_override();
                    maybe_push(hwnd, role, msg, w, l, ime);
                    return 0;
                }
                WM_LBUTTONDOWN | WM_LBUTTONUP | WM_RBUTTONDOWN | WM_RBUTTONUP | WM_MBUTTONDOWN
                | WM_MBUTTONUP | WM_XBUTTONDOWN | WM_XBUTTONUP | WM_MOUSEMOVE | WM_MOUSEWHEEL
                | WM_MOUSEHWHEEL | WM_CAPTURECHANGED => {
                    maybe_push(hwnd, role, msg, w, l, None);
                    return 0;
                }
                _ => {}
            }
        }
        DefWindowProcW(hwnd, msg, w, l)
    }

    fn maybe_push(
        hwnd: HWND,
        role: WindowRole,
        msg: u32,
        w: WPARAM,
        l: LPARAM,
        ime_virtual_key: Option<u16>,
    ) {
        if !RECORDING.load(Ordering::Acquire) {
            return;
        }
        push_raw(RawMessage {
            role,
            hwnd: hwnd as usize,
            msg,
            w,
            l,
            at: Instant::now(),
            native_ms: unsafe { GetMessageTime() as u32 },
            ime_virtual_key,
        });
    }

    fn paint_window(hwnd: HWND, role: WindowRole) {
        unsafe {
            let mut paint = PAINTSTRUCT::default();
            let dc = BeginPaint(hwnd, &mut paint);
            if dc.is_null() {
                return;
            }
            let mut rect = RECT::default();
            GetClientRect(hwnd, &mut rect);
            let background = match role {
                WindowRole::Primary => 0x201A18,
                WindowRole::Secondary => 0x1B2433,
            };
            let brush = CreateSolidBrush(background);
            FillRect(dc, &rect, brush);
            DeleteObject(brush);
            SetBkMode(dc, TRANSPARENT as i32);
            SetTextColor(dc, 0xF4F1EC);
            let font = GetStockObject(DEFAULT_GUI_FONT);
            let old_font = SelectObject(dc, font);
            let text = match role {
                WindowRole::Primary => w!(
                    "MERIDIAN  STATE CHECK\nPrivate visible test window\n\nEsc or leaving this window stops.\nDo not move the pointer or press keys."
                ),
                WindowRole::Secondary => w!(
                    "MERIDIAN  STATE CHECK\nSecond owned blank window\n\nUsed only for normal foreground blur verification."
                ),
            };
            DrawTextW(
                dc,
                text,
                -1,
                &mut rect,
                DT_CENTER | DT_VCENTER | DT_WORDBREAK | DT_NOPREFIX,
            );
            SelectObject(dc, old_font);
            EndPaint(hwnd, &paint);
        }
    }

    fn hex_handle(value: usize) -> String {
        format!("0x{value:x}")
    }

    fn suffix(serial: &str) -> String {
        serial
            .get(serial.len().saturating_sub(4)..)
            .unwrap_or(serial)
            .to_owned()
    }

    fn round_ms(duration: Duration) -> f64 {
        (duration.as_secs_f64() * 1_000_000.0).round() / 1_000.0
    }

    fn round2(value: f64) -> f64 {
        (value * 100.0).round() / 100.0
    }

    fn progress(message: &str) {
        println!("[state_check] {message}");
        let _ = io::stdout().flush();
    }

    fn report_phase(report: &mut Report, phase: &str) {
        report.phase = phase.into();
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn layout_keeps_cursor_in_primary_and_windows_non_overlapping() {
            let work = RectPx {
                left: -1920,
                top: 0,
                right: 0,
                bottom: 1040,
            };
            let cursor = [-1500, 500];
            let (primary, secondary) = layout_windows(work, cursor).unwrap();
            assert!(primary.contains(cursor));
            assert!(work.contains_rect(primary));
            assert!(work.contains_rect(secondary));
            assert!(!primary.intersects_with_gap(secondary, 0));
            assert!(primary.width() >= 180 && primary.height() >= 120);
            assert!(secondary.width() >= 180 && secondary.height() >= 130);
        }

        #[test]
        fn layout_rejects_impossible_work_area() {
            let work = RectPx {
                left: 0,
                top: 0,
                right: 320,
                bottom: 220,
            };
            assert!(layout_windows(work, [160, 110]).is_err());
        }
    }
}
