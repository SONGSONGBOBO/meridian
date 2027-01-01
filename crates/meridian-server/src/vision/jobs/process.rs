use meridian_core::CoreError;
use serde_json::Value;
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::time::{Duration, Instant};
use tempfile::{Builder as TempBuilder, TempDir};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::model::Trainer;
use super::storage::is_link_like;
use super::validate::sanitize_message;

pub(super) const MAX_STDOUT_LINE_BYTES: usize = 2 * 1024 * 1024;
const MAX_STDERR_BYTES: usize = 64 * 1024;
const RUNTIME_TIMEOUT: Duration = Duration::from_secs(60);
const RUNTIME_EXIT_GRACE: Duration = Duration::from_secs(60);
const PROCESS_EXIT_GRACE: Duration = Duration::from_secs(5);
const KILL_WAIT: Duration = Duration::from_secs(5);
const STDERR_JOIN_WAIT: Duration = Duration::from_secs(2);
const MAIN_ASSET_NAME: &str = "main.py";
const SANDBOX_DIRS: [&str; 6] = ["tmp", "home", "ultralytics", "matplotlib", "cache", "torch"];

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

#[derive(Clone, Copy)]
struct WorkerAsset {
    name: &'static str,
    bytes: &'static [u8],
}

#[cfg(any(not(vision_without_python), test))]
macro_rules! worker_asset {
    ($name:literal) => {
        WorkerAsset {
            name: $name,
            bytes: include_bytes!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../tools/vision/worker/",
                $name
            )),
        }
    };
}

#[cfg(all(vision_without_python, not(test)))]
const WORKER_ASSETS: [WorkerAsset; 0] = [];
#[cfg(any(not(vision_without_python), test))]
const WORKER_ASSETS: [WorkerAsset; 13] = [
    worker_asset!("main.py"),
    worker_asset!("cli.py"),
    worker_asset!("contracts.py"),
    worker_asset!("dataset.py"),
    worker_asset!("engine.py"),
    worker_asset!("image_io.py"),
    worker_asset!("offline.py"),
    worker_asset!("onnx_export.py"),
    worker_asset!("runtime.py"),
    worker_asset!("training.py"),
    worker_asset!("vision_common.py"),
    worker_asset!("vision_safety.py"),
    worker_asset!("vision_training_contracts.py"),
];

pub(super) fn python_configured() -> bool {
    configured_python().is_some()
}

fn configured_python() -> Option<PathBuf> {
    if cfg!(vision_without_python) {
        return None;
    }
    let path = PathBuf::from(std::env::var_os("MERIDIAN_VISION_PYTHON")?);
    if !path.is_absolute() {
        return None;
    }
    let metadata = fs::metadata(&path).ok()?;
    metadata.is_file().then_some(path)
}

pub(super) fn configured_burn() -> Option<PathBuf> {
    if !cfg!(feature = "vision-burn") {
        return None;
    }
    let path = match std::env::var_os("MERIDIAN_VISION_BURN") {
        Some(value) => PathBuf::from(value),
        None => std::env::current_exe()
            .ok()?
            .parent()?
            .join("vision-runtime")
            .join(format!(
                "meridian-vision-burn{}",
                std::env::consts::EXE_SUFFIX
            )),
    };
    if !path.is_absolute() {
        return None;
    }
    let meta = fs::symlink_metadata(&path).ok()?;
    (!is_link_like(&meta) && meta.is_file() && meta.len() > 0).then_some(path)
}

pub(super) fn configured_weights(backend: Trainer) -> Option<PathBuf> {
    let (key, suffix) = match backend {
        Trainer::Python => ("MERIDIAN_VISION_WEIGHTS", "pt"),
        Trainer::Burn => ("MERIDIAN_VISION_BURN_WEIGHTS", "bpk"),
    };
    let path = PathBuf::from(std::env::var_os(key)?);
    if !path.is_absolute() {
        return None;
    }
    let metadata = fs::symlink_metadata(&path).ok()?;
    if is_link_like(&metadata)
        || !metadata.is_file()
        || metadata.len() == 0
        || !path
            .extension()
            .and_then(OsStr::to_str)
            .is_some_and(|extension| extension.eq_ignore_ascii_case(suffix))
    {
        return None;
    }
    Some(path)
}

#[derive(Clone, Copy)]
pub(super) enum WorkerMode {
    Runtime,
    Train(Trainer),
    Serve(Trainer),
}

impl WorkerMode {
    fn argument(self) -> &'static str {
        match self {
            Self::Runtime => "runtime",
            Self::Train(_) => "train",
            Self::Serve(_) => "serve",
        }
    }
}

pub(super) struct WorkerSandbox {
    temp: TempDir,
    main_py: PathBuf,
}

impl WorkerSandbox {
    fn materialize(backend: Trainer) -> Result<Self, CoreError> {
        let temp = TempBuilder::new()
            .prefix("meridian-vision-worker-")
            .tempdir()
            .map_err(|error| {
                CoreError::ToolUnavailable(format!("无法创建 Vision worker 临时目录：{error}"))
            })?;
        for name in SANDBOX_DIRS {
            create_private_dir(&temp.path().join(name))?;
        }

        if backend == Trainer::Burn {
            return Ok(Self {
                temp,
                main_py: PathBuf::new(),
            });
        }
        let mut main_bytes = None;
        for asset in &WORKER_ASSETS {
            if asset.name == MAIN_ASSET_NAME {
                main_bytes = Some(asset.bytes);
            }
            write_worker_asset(temp.path(), asset)?;
        }
        let Some(main_bytes) = main_bytes.filter(|bytes| !bytes.is_empty()) else {
            return Err(CoreError::ToolUnavailable(
                "Vision worker 嵌入资源缺少有效的 main.py".to_string(),
            ));
        };
        let main_py = temp.path().join(MAIN_ASSET_NAME);
        let metadata = fs::symlink_metadata(&main_py).map_err(CoreError::Io)?;
        if is_link_like(&metadata)
            || !metadata.is_file()
            || metadata.len() != main_bytes.len() as u64
        {
            return Err(CoreError::ToolUnavailable(
                "Vision worker main.py 无效".to_string(),
            ));
        }
        Ok(Self { temp, main_py })
    }

    fn root(&self) -> &Path {
        self.temp.path()
    }

    fn main_py(&self) -> &Path {
        &self.main_py
    }
}

fn write_worker_asset(root: &Path, asset: &WorkerAsset) -> Result<(), CoreError> {
    let destination = root.join(asset.name);
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&destination)
        .map_err(|error| {
            CoreError::ToolUnavailable(format!("无法写入 Vision worker {}：{error}", asset.name))
        })?;
    set_private_file_mode(&file)?;
    file.write_all(asset.bytes).map_err(|error| {
        CoreError::ToolUnavailable(format!("无法写入 Vision worker {}：{error}", asset.name))
    })?;
    Ok(())
}

fn create_private_dir(path: &Path) -> Result<(), CoreError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(path)
            .map_err(CoreError::Io)
    }
    #[cfg(not(unix))]
    {
        std::fs::DirBuilder::new()
            .create(path)
            .map_err(CoreError::Io)
    }
}

fn set_private_file_mode(file: &File) -> Result<(), CoreError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .map_err(CoreError::Io)?;
    }
    #[cfg(not(unix))]
    {
        let _ = file;
    }
    Ok(())
}

pub(super) struct WorkerSpawn {
    pub(super) process: WorkerProcess,
    pub(super) stdin: Option<ChildStdin>,
    pub(super) stdout: BufReader<ChildStdout>,
}

pub(super) struct WorkerProcess {
    child: Child,
    pid: Option<u32>,
    exited: Option<ExitStatus>,
    stderr_task: Option<JoinHandle<()>>,
    _sandbox: WorkerSandbox,
}

pub(super) enum ExitWait {
    Exited(ExitStatus),
    TimedOut,
    Cancelled,
}

pub(super) async fn spawn_worker(
    mode: WorkerMode,
    run_dir: Option<&Path>,
    interactive_stdin: bool,
    device: Option<&str>,
) -> Result<WorkerSpawn, CoreError> {
    let backend = match mode {
        WorkerMode::Runtime => Trainer::Python,
        WorkerMode::Train(trainer) | WorkerMode::Serve(trainer) => trainer,
    };
    let executable = match backend {
        Trainer::Python => configured_python().ok_or_else(|| {
            CoreError::ToolUnavailable(
                "未配置有效的 MERIDIAN_VISION_PYTHON 绝对解释器路径".to_string(),
            )
        })?,
        Trainer::Burn => configured_burn().ok_or_else(|| {
            CoreError::ToolUnavailable("请配置 Burn 运行程序 MERIDIAN_VISION_BURN".to_string())
        })?,
    };
    let sandbox = WorkerSandbox::materialize(backend)?;
    let mut command = Command::new(executable);
    let cwd = match mode {
        WorkerMode::Train(_) => run_dir.ok_or_else(|| CoreError::bad_request("缺少训练目录"))?,
        WorkerMode::Runtime | WorkerMode::Serve(_) => sandbox.root(),
    };
    if backend == Trainer::Python {
        command
            .args(["-I", "-u", "-X", "utf8"])
            .arg(sandbox.main_py());
    }
    command
        .arg(mode.argument())
        .current_dir(cwd)
        .stdin(if interactive_stdin {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    configure_child_environment(&mut command, &sandbox, device);
    if !matches!(mode, WorkerMode::Serve(_)) {
        if let Some(weights) = configured_weights(backend) {
            command.env(
                match backend {
                    Trainer::Python => "MERIDIAN_VISION_WEIGHTS",
                    Trainer::Burn => "MERIDIAN_VISION_BURN_WEIGHTS",
                },
                weights,
            );
        }
        if backend == Trainer::Python {
            if let Some(deps) = std::env::var_os("MERIDIAN_VISION_ONNX_DEPS")
                .map(PathBuf::from)
                .filter(|p| {
                    p.is_absolute()
                        && fs::symlink_metadata(p).is_ok_and(|m| m.is_dir() && !is_link_like(&m))
                })
            {
                command.env("MERIDIAN_VISION_ONNX_DEPS", deps);
            }
        }
    }
    if backend == Trainer::Burn {
        let dir = run_dir.ok_or_else(|| CoreError::bad_request("缺少 Burn 模型目录"))?;
        let cache = super::storage::burn_cache(dir)?;
        command
            .env("RAYON_NUM_THREADS", "4")
            .env("MERIDIAN_VISION_BURN_CACHE", cache)
            .env("CUBECL_THROUGHPUT_PROBE", "false");
    }
    #[cfg(unix)]
    command.process_group(0);
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);

    let mut child = command.spawn().map_err(|error| {
        CoreError::ToolUnavailable(format!("无法启动 Vision {backend:?}：{error}"))
    })?;
    let pid = child.id();
    let stdin = if interactive_stdin {
        child.stdin.take()
    } else {
        None
    };
    let stdout = child.stdout.take().map(BufReader::new);
    let stderr = child.stderr.take();
    let (Some(stdout), Some(stderr)) = (stdout, stderr) else {
        let _ = child.start_kill();
        return Err(CoreError::ToolUnavailable(
            "无法建立 Vision worker 标准输出管道".to_string(),
        ));
    };
    if interactive_stdin && stdin.is_none() {
        let _ = child.start_kill();
        return Err(CoreError::ToolUnavailable(
            "无法建立 Vision worker 标准输入管道".to_string(),
        ));
    }
    let stderr_task = tokio::spawn(async move {
        drain_bounded(stderr, MAX_STDERR_BYTES).await;
    });
    Ok(WorkerSpawn {
        process: WorkerProcess {
            child,
            pid,
            exited: None,
            stderr_task: Some(stderr_task),
            _sandbox: sandbox,
        },
        stdin,
        stdout,
    })
}

fn configure_child_environment(
    command: &mut Command,
    sandbox: &WorkerSandbox,
    device: Option<&str>,
) {
    const SAFE_INHERITED: &[&str] = &[
        "PATH",
        "SYSTEMROOT",
        "WINDIR",
        "SYSTEMDRIVE",
        "OS",
        "NUMBER_OF_PROCESSORS",
        "PROCESSOR_ARCHITECTURE",
        "PROCESSOR_IDENTIFIER",
        "LANG",
        "LC_ALL",
        "TZ",
    ];
    command.env_clear();
    for key in SAFE_INHERITED {
        if let Some(value) = std::env::var_os(key) {
            if !value.is_empty() {
                command.env(key, value);
            }
        }
    }

    let root = sandbox.root();
    command
        .env("HOME", root.join("home"))
        .env("USERPROFILE", root.join("home"))
        .env("TEMP", root.join("tmp"))
        .env("TMP", root.join("tmp"))
        .env("TMPDIR", root.join("tmp"))
        .env("YOLO_CONFIG_DIR", root.join("ultralytics"))
        .env("YOLO_AUTOINSTALL", "false")
        .env("YOLO_OFFLINE", "true")
        .env("YOLO_VERBOSE", "false")
        .env("MPLBACKEND", "Agg")
        .env("MPLCONFIGDIR", root.join("matplotlib"))
        .env("XDG_CACHE_HOME", root.join("cache"))
        .env("TORCH_HOME", root.join("torch"))
        .env("HF_HUB_OFFLINE", "1")
        .env("TRANSFORMERS_OFFLINE", "1")
        .env("WANDB_MODE", "disabled")
        .env("NO_ALBUMENTATIONS_UPDATE", "1")
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env("PYTHONNOUSERSITE", "1")
        .env("OMP_WAIT_POLICY", "PASSIVE")
        .env("MKL_DYNAMIC", "FALSE");

    let threads = std::thread::available_parallelism()
        .map(|value| value.get())
        .unwrap_or(4)
        .clamp(1, 4)
        .to_string();
    for key in [
        "OMP_NUM_THREADS",
        "MKL_NUM_THREADS",
        "OPENBLAS_NUM_THREADS",
        "NUMEXPR_NUM_THREADS",
        "VECLIB_MAXIMUM_THREADS",
        "TORCH_NUM_THREADS",
    ] {
        command.env(key, &threads);
    }
    #[cfg(target_os = "linux")]
    command.env("MALLOC_ARENA_MAX", "2");

    match device {
        Some("cpu") => {
            command.env("CUDA_VISIBLE_DEVICES", "");
        }
        Some("0") => {
            command.env("CUDA_VISIBLE_DEVICES", "0");
        }
        _ => {}
    }
}

impl WorkerProcess {
    pub(super) async fn stop(&mut self) {
        if self.exited.is_none() {
            if let Some(pid) = self.pid {
                kill_process_tree(pid).await;
            }
            let _ = self.child.start_kill();
            if let Ok(Ok(status)) = tokio::time::timeout(KILL_WAIT, self.child.wait()).await {
                self.exited = Some(status);
            }
        }
        if let Some(task) = self.stderr_task.take() {
            let _ = tokio::time::timeout(STDERR_JOIN_WAIT, task).await;
        }
    }

    pub(super) async fn wait_exit(&mut self, wait: Duration) -> Option<ExitStatus> {
        if let Some(status) = self.exited {
            return Some(status);
        }
        match tokio::time::timeout(wait, self.child.wait()).await {
            Ok(Ok(status)) => {
                self.exited = Some(status);
                Some(status)
            }
            _ => None,
        }
    }

    pub(super) async fn wait_exit_or_cancel(
        &mut self,
        wait: Duration,
        token: &CancellationToken,
    ) -> io::Result<ExitWait> {
        let deadline = Instant::now() + wait;
        loop {
            if let Some(status) = self.exited {
                return Ok(ExitWait::Exited(status));
            }
            if let Some(status) = self.child.try_wait()? {
                self.exited = Some(status);
                return Ok(ExitWait::Exited(status));
            }
            if token.is_cancelled() {
                return Ok(ExitWait::Cancelled);
            }
            let now = Instant::now();
            if now >= deadline {
                return Ok(ExitWait::TimedOut);
            }
            let slice = (deadline - now).min(Duration::from_millis(100));
            tokio::select! {
                _ = token.cancelled() => return Ok(ExitWait::Cancelled),
                _ = tokio::time::sleep(slice) => {}
            }
        }
    }
}

impl Drop for WorkerProcess {
    fn drop(&mut self) {
        if self.exited.is_none() {
            if let Some(pid) = self.pid {
                kill_process_tree_sync(pid);
            }
            let _ = self.child.start_kill();
        }
    }
}

#[cfg(unix)]
async fn kill_process_tree(pid: u32) {
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    if let Ok(pid) = i32::try_from(pid) {
        // Every worker starts as its own process group (process_group(0)).
        unsafe {
            kill(-pid, 9);
            kill(pid, 9);
        }
    }
}

#[cfg(unix)]
fn kill_process_tree_sync(pid: u32) {
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    if let Ok(pid) = i32::try_from(pid) {
        unsafe {
            kill(-pid, 9);
            kill(pid, 9);
        }
    }
}

#[cfg(windows)]
fn taskkill_path() -> Option<PathBuf> {
    let root = std::env::var_os("SystemRoot").or_else(|| std::env::var_os("WINDIR"))?;
    let path = PathBuf::from(root).join("System32").join("taskkill.exe");
    path.is_file().then_some(path)
}

#[cfg(windows)]
async fn kill_process_tree(pid: u32) {
    let Some(taskkill) = taskkill_path() else {
        return;
    };
    let mut command = Command::new(taskkill);
    command
        .arg("/PID")
        .arg(pid.to_string())
        .arg("/T")
        .arg("/F")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env_clear()
        .kill_on_drop(true);
    if let Some(root) = std::env::var_os("SystemRoot").or_else(|| std::env::var_os("WINDIR")) {
        command.env("SystemRoot", root);
    }
    command.creation_flags(CREATE_NO_WINDOW);
    let _ = tokio::time::timeout(Duration::from_secs(3), command.status()).await;
}

#[cfg(windows)]
fn kill_process_tree_sync(pid: u32) {
    use std::os::windows::process::CommandExt;
    let Some(taskkill) = taskkill_path() else {
        return;
    };
    let mut command = std::process::Command::new(taskkill);
    command
        .arg("/PID")
        .arg(pid.to_string())
        .arg("/T")
        .arg("/F")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .env_clear();
    if let Some(root) = std::env::var_os("SystemRoot").or_else(|| std::env::var_os("WINDIR")) {
        command.env("SystemRoot", root);
    }
    command.creation_flags(CREATE_NO_WINDOW);
    let _ = command.status();
}

async fn drain_bounded(mut reader: impl AsyncRead + Unpin, max: usize) {
    let mut tail = Vec::with_capacity(max.min(8192));
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                tail.extend_from_slice(&chunk[..count]);
                if tail.len() > max {
                    let excess = tail.len() - max;
                    tail.drain(..excess);
                }
            }
        }
    }
}

pub(super) async fn read_bounded_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max: usize,
) -> io::Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return if line.is_empty() {
                Ok(None)
            } else {
                Ok(Some(line))
            };
        }
        if let Some(newline) = available.iter().position(|byte| *byte == b'\n') {
            if line.len().saturating_add(newline) > max {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "worker output line exceeds limit",
                ));
            }
            line.extend_from_slice(&available[..newline]);
            reader.consume(newline + 1);
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(Some(line));
        }
        let count = available.len();
        if line.len().saturating_add(count) > max {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "worker output line exceeds limit",
            ));
        }
        line.extend_from_slice(available);
        reader.consume(count);
    }
}

pub(super) async fn read_first_nonempty_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max: usize,
) -> io::Result<Option<Vec<u8>>> {
    loop {
        match read_bounded_line(reader, max).await? {
            Some(line) if line.iter().all(u8::is_ascii_whitespace) => continue,
            line => return Ok(line),
        }
    }
}

pub(super) fn parse_json_line(line: &[u8]) -> Result<Value, String> {
    serde_json::from_slice(line).map_err(|_| "输出不是有效的 JSON".to_string())
}

pub(super) fn worker_error(value: &Value) -> Option<String> {
    let error = value.get("error")?.as_str()?;
    let sanitized = sanitize_message(error);
    Some(if sanitized.is_empty() {
        "Python worker 返回未知错误".to_string()
    } else {
        sanitized
    })
}

pub(super) async fn runtime_probe(shutdown: &CancellationToken) -> Result<Value, CoreError> {
    if shutdown.is_cancelled() {
        return Err(CoreError::conflict("服务正在关闭"));
    }
    let Some(python) = configured_python() else {
        return Ok(runtime_failure(
            "尚未配置有效的 MERIDIAN_VISION_PYTHON 绝对解释器路径",
            "",
            false,
        ));
    };
    let pretrained = configured_weights(Trainer::Python).is_some();
    let python_display = python.to_string_lossy().to_string();
    let spawned = spawn_worker(WorkerMode::Runtime, None, false, None).await;
    let WorkerSpawn {
        mut process,
        mut stdout,
        ..
    } = match spawned {
        Ok(spawn) => spawn,
        Err(error) => {
            return Ok(runtime_failure(
                &error.to_string(),
                &python_display,
                pretrained,
            ));
        }
    };

    let line_result = tokio::select! {
        _ = shutdown.cancelled() => {
            process.stop().await;
            return Err(CoreError::conflict("服务正在关闭"));
        }
        result = tokio::time::timeout(
            RUNTIME_TIMEOUT,
            read_first_nonempty_line(&mut stdout, MAX_STDOUT_LINE_BYTES),
        ) => result,
    };

    let line = match line_result {
        Err(_) => {
            process.stop().await;
            if shutdown.is_cancelled() {
                return Err(CoreError::conflict("服务正在关闭"));
            }
            return Ok(runtime_failure(
                "运行时探测超时",
                &python_display,
                pretrained,
            ));
        }
        Ok(Err(_)) => {
            process.stop().await;
            return Ok(runtime_failure(
                "运行时探测输出异常",
                &python_display,
                pretrained,
            ));
        }
        Ok(Ok(None)) => {
            let status = process.wait_exit(PROCESS_EXIT_GRACE).await;
            process.stop().await;
            let message = match status.and_then(|status| status.code()) {
                Some(code) => format!("运行时探测未返回结果（退出码 {code}）"),
                None => "运行时探测未返回结果".to_string(),
            };
            return Ok(runtime_failure(&message, &python_display, pretrained));
        }
        Ok(Ok(Some(line))) => line,
    };

    let parsed = parse_json_line(&line);
    let exit_wait = process
        .wait_exit_or_cancel(RUNTIME_EXIT_GRACE, shutdown)
        .await;
    process.stop().await;
    if shutdown.is_cancelled() {
        return Err(CoreError::conflict("服务正在关闭"));
    }
    let value = match parsed {
        Ok(value) => value,
        Err(_) => {
            return Ok(runtime_failure(
                "运行时探测返回了无效 JSON",
                &python_display,
                pretrained,
            ));
        }
    };
    if let Some(error) = worker_error(&value) {
        return Ok(runtime_failure(&error, &python_display, pretrained));
    }
    match exit_wait {
        Ok(ExitWait::Exited(status)) if status.success() => {}
        Ok(ExitWait::Exited(status)) => {
            let message = match status.code() {
                Some(code) => format!("运行时探测进程异常退出（退出码 {code}）"),
                None => "运行时探测进程被异常终止".to_string(),
            };
            return Ok(runtime_failure(&message, &python_display, pretrained));
        }
        Ok(ExitWait::TimedOut) => {
            return Ok(runtime_failure(
                "运行时探测进程在完成后未及时退出",
                &python_display,
                pretrained,
            ));
        }
        Ok(ExitWait::Cancelled) => {
            return Err(CoreError::conflict("服务正在关闭"));
        }
        Err(_) => {
            return Ok(runtime_failure(
                "无法确认运行时探测进程退出状态",
                &python_display,
                pretrained,
            ));
        }
    }
    match normalize_runtime(&value, &python_display, pretrained) {
        Ok(runtime) => Ok(runtime),
        Err(message) => Ok(runtime_failure(&message, &python_display, pretrained)),
    }
}

fn normalize_runtime(
    value: &Value,
    configured_python: &str,
    weights_configured: bool,
) -> Result<Value, String> {
    let object = value
        .as_object()
        .ok_or_else(|| "运行时探测响应必须是对象".to_string())?;
    let ready = object
        .get("ready")
        .and_then(Value::as_bool)
        .ok_or_else(|| "运行时探测缺少 ready".to_string())?;
    let string_field = |key: &str| -> Result<String, String> {
        match object.get(key) {
            Some(Value::String(value)) => Ok(sanitize_message(value)),
            Some(Value::Null) | None => Ok(String::new()),
            Some(_) => Err(format!("运行时字段 {key} 必须是字符串")),
        }
    };
    let bool_field = |key: &str| -> Result<bool, String> {
        match object.get(key) {
            Some(Value::Bool(value)) => Ok(*value),
            Some(Value::Null) | None => Ok(false),
            Some(_) => Err(format!("运行时字段 {key} 必须是布尔值")),
        }
    };
    let mut python = string_field("python")?;
    if python.is_empty() {
        python = sanitize_message(configured_python);
    }
    let ultralytics = string_field("ultralytics")?;
    let torch = string_field("torch")?;
    let cuda = bool_field("cuda")?;
    let device = string_field("device")?;
    let ocr = bool_field("ocr")?;
    let pretrained = bool_field("pretrained")? && weights_configured;
    let mut message = string_field("message")?;
    if message.is_empty() && !ready {
        message = "Python 运行环境不完整".to_string();
    }
    Ok(serde_json::json!({
        "ready": ready,
        "python": python,
        "ultralytics": ultralytics,
        "torch": torch,
        "cuda": cuda,
        "device": device,
        "ocr": ocr,
        "pretrained": pretrained,
        "message": message,
    }))
}

fn runtime_failure(message: &str, python: &str, pretrained: bool) -> Value {
    serde_json::json!({
        "ready": false,
        "python": sanitize_message(python),
        "ultralytics": "",
        "torch": "",
        "cuda": false,
        "device": "",
        "ocr": false,
        "pretrained": pretrained,
        "message": sanitize_message(message),
    })
}

pub(super) struct ServeProcess {
    process: WorkerProcess,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

pub(super) enum ServeResponse {
    Json(Value),
    WorkerError(String),
}

pub(super) enum ServeExchangeError {
    Closed,
    Protocol,
    Io,
}

impl ServeProcess {
    pub(super) async fn spawn(backend: Trainer, run_dir: Option<&Path>) -> Result<Self, CoreError> {
        let WorkerSpawn {
            process,
            stdin,
            stdout,
        } = spawn_worker(WorkerMode::Serve(backend), run_dir, true, None).await?;
        let Some(stdin) = stdin else {
            return Err(CoreError::ToolUnavailable(
                "无法建立推理进程输入管道".to_string(),
            ));
        };
        Ok(Self {
            process,
            stdin,
            stdout,
        })
    }

    pub(super) async fn exchange(
        &mut self,
        request: &Value,
    ) -> Result<ServeResponse, ServeExchangeError> {
        let mut line = serde_json::to_vec(request).map_err(|_| ServeExchangeError::Io)?;
        line.push(b'\n');
        self.stdin
            .write_all(&line)
            .await
            .map_err(|_| ServeExchangeError::Closed)?;
        self.stdin
            .flush()
            .await
            .map_err(|_| ServeExchangeError::Closed)?;
        loop {
            match read_bounded_line(&mut self.stdout, MAX_STDOUT_LINE_BYTES).await {
                Ok(None) => return Err(ServeExchangeError::Closed),
                Ok(Some(line)) if line.iter().all(u8::is_ascii_whitespace) => continue,
                Ok(Some(line)) => {
                    let value = parse_json_line(&line).map_err(|_| ServeExchangeError::Protocol)?;
                    if let Some(error) = worker_error(&value) {
                        return Ok(ServeResponse::WorkerError(error));
                    }
                    return Ok(ServeResponse::Json(value));
                }
                Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                    return Err(ServeExchangeError::Protocol);
                }
                Err(_) => return Err(ServeExchangeError::Io),
            }
        }
    }

    pub(super) async fn stop(mut self) {
        self.process.stop().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn worker_source_dir() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tools/vision/worker")
    }

    fn env_value<'a>(command: &'a Command, key: &str) -> Option<&'a OsStr> {
        command
            .as_std()
            .get_envs()
            .find(|(name, _)| *name == OsStr::new(key))
            .and_then(|(_, value)| value)
    }

    #[test]
    fn embedded_worker_assets_match_source_top_level_python_files() {
        let worker_dir = worker_source_dir();
        let mut source = Vec::new();
        for entry in fs::read_dir(&worker_dir).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if path.extension() != Some(OsStr::new("py")) {
                continue;
            }
            assert!(
                entry.file_type().unwrap().is_file(),
                "worker top-level .py entry must be a regular file: {}",
                path.display()
            );
            source.push(entry.file_name().into_string().unwrap());
        }
        source.sort();

        let mut embedded = Vec::new();
        for asset in &WORKER_ASSETS {
            assert!(
                !asset.name.is_empty()
                    && asset.name.ends_with(".py")
                    && !asset.name.contains('/')
                    && !asset.name.contains('\\'),
                "embedded worker asset must be a top-level .py file: {}",
                asset.name
            );
            assert!(
                !asset.bytes.is_empty(),
                "embedded worker asset must not be empty: {}",
                asset.name
            );
            let source_bytes = fs::read(worker_dir.join(asset.name)).unwrap();
            assert_eq!(
                asset.bytes,
                source_bytes.as_slice(),
                "embedded worker asset is stale: {}",
                asset.name
            );
            embedded.push(asset.name.to_string());
        }
        embedded.sort();

        assert_eq!(WORKER_ASSETS.len(), 13);
        assert_eq!(embedded, source);
        assert_eq!(
            WORKER_ASSETS
                .iter()
                .filter(|asset| asset.name == MAIN_ASSET_NAME)
                .count(),
            1
        );
    }

    #[test]
    fn worker_sandbox_writes_only_explicit_assets_and_dirs() {
        let sandbox = WorkerSandbox::materialize(Trainer::Python).unwrap();
        let mut files = Vec::new();
        let mut dirs = Vec::new();
        for entry in fs::read_dir(sandbox.root()).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name().into_string().unwrap();
            let file_type = entry.file_type().unwrap();
            if file_type.is_file() {
                files.push(name);
            } else if file_type.is_dir() {
                dirs.push(name);
            } else {
                panic!("sandbox contains unexpected entry: {name}");
            }
        }
        files.sort();
        dirs.sort();

        let mut expected_files: Vec<String> = WORKER_ASSETS
            .iter()
            .map(|asset| asset.name.to_string())
            .collect();
        expected_files.sort();
        let mut expected_dirs: Vec<String> =
            SANDBOX_DIRS.iter().map(|name| name.to_string()).collect();
        expected_dirs.sort();

        assert_eq!(files, expected_files);
        assert_eq!(dirs, expected_dirs);
        assert!(!files.iter().any(|name| name.ends_with(".pyc")));
        assert!(!files.iter().any(|name| name == ".yolo-config"));
        assert!(!dirs
            .iter()
            .any(|name| name == "__pycache__" || name == ".yolo-config"));

        for asset in &WORKER_ASSETS {
            let materialized = fs::read(sandbox.root().join(asset.name)).unwrap();
            assert_eq!(materialized.as_slice(), asset.bytes);
        }
        let main_asset = WORKER_ASSETS
            .iter()
            .find(|asset| asset.name == MAIN_ASSET_NAME)
            .unwrap();
        assert_eq!(sandbox.main_py(), sandbox.root().join(MAIN_ASSET_NAME));
        let materialized_main = fs::read(sandbox.main_py()).unwrap();
        assert_eq!(materialized_main.as_slice(), main_asset.bytes);
    }

    #[test]
    fn worker_environment_disables_bytecode_and_isolates_runtime_paths() {
        let sandbox = WorkerSandbox::materialize(Trainer::Python).unwrap();
        let mut command = Command::new("python");
        configure_child_environment(&mut command, &sandbox, Some("cpu"));

        assert_eq!(
            env_value(&command, "PYTHONDONTWRITEBYTECODE"),
            Some(OsStr::new("1"))
        );
        assert_eq!(
            env_value(&command, "YOLO_OFFLINE"),
            Some(OsStr::new("true"))
        );
        assert_eq!(
            env_value(&command, "YOLO_AUTOINSTALL"),
            Some(OsStr::new("false"))
        );
        assert_eq!(
            env_value(&command, "YOLO_VERBOSE"),
            Some(OsStr::new("false"))
        );
        assert_eq!(
            env_value(&command, "CUDA_VISIBLE_DEVICES"),
            Some(OsStr::new(""))
        );

        for (key, directory) in [
            ("HOME", "home"),
            ("USERPROFILE", "home"),
            ("TEMP", "tmp"),
            ("TMP", "tmp"),
            ("TMPDIR", "tmp"),
            ("YOLO_CONFIG_DIR", "ultralytics"),
            ("MPLCONFIGDIR", "matplotlib"),
            ("XDG_CACHE_HOME", "cache"),
            ("TORCH_HOME", "torch"),
        ] {
            let expected = sandbox.root().join(directory);
            assert!(expected.is_dir(), "{key} directory was not created");
            assert_eq!(
                env_value(&command, key),
                Some(expected.as_os_str()),
                "{key}"
            );
        }

        let mut gpu_command = Command::new("python");
        configure_child_environment(&mut gpu_command, &sandbox, Some("0"));
        let gpu_visible = env_value(&gpu_command, "CUDA_VISIBLE_DEVICES");
        assert_eq!(gpu_visible, Some(OsStr::new("0")));
    }
}
