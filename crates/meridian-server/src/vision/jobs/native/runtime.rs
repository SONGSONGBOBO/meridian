use libloading::Library;
use ort::{
    ep::{self, ExecutionProvider, ExecutionProviderDispatch},
    session::Session,
    sys::{OrtApi, OrtApiBase, ORT_API_VERSION},
};
use std::{
    env,
    ffi::{OsStr, OsString},
    fs, io,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

const MAX_MODEL_BYTES: u64 = 512 * 1024 * 1024;
const MAX_CPU_THREADS: usize = 4;

static RUNTIME: Mutex<Option<Runtime>> = Mutex::new(None);
static SESSION_PROVIDER: OnceLock<Provider> = OnceLock::new();
static TEXT_PROVIDER: OnceLock<Provider> = OnceLock::new();

struct Runtime {
    provider: Provider,
    // ORT retains pointers into this library for the life of the process.
    _library: Library,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Provider {
    Cpu,
    Cuda,
    DirectMl,
}

impl Provider {
    fn parse(value: Option<&OsStr>) -> Result<Self, String> {
        let Some(value) = value else {
            return Ok(Self::Cpu);
        };
        match value.to_str() {
            Some("cpu") => Ok(Self::Cpu),
            Some("cuda") => Ok(Self::Cuda),
            Some("directml") => Ok(Self::DirectMl),
            _ => Err("MERIDIAN_VISION_EP 只接受 cpu、cuda 或 directml".to_owned()),
        }
    }

    fn for_text(self, selected: Option<&OsStr>) -> Result<Self, String> {
        match selected {
            None => Ok(self),
            Some(value) => Self::parse(Some(value))
                .map_err(|_| "MERIDIAN_VISION_OCR_EP 只接受 cpu、cuda 或 directml".to_owned()),
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Cpu => "cpu",
            Self::Cuda => "cuda",
            Self::DirectMl => "directml",
        }
    }

    fn dispatch(self) -> Result<ExecutionProviderDispatch, String> {
        match self {
            Self::Cpu => self.require(ep::CPU::default().with_arena_allocator(true)),
            Self::Cuda => self.require(
                ep::CUDA::default()
                    .with_conv_algorithm_search(ep::cuda::ConvAlgorithmSearch::Heuristic)
                    .with_tf32(false),
            ),
            Self::DirectMl => self.require(ep::DirectML::default()),
        }
    }

    fn require(
        self,
        ep: impl ExecutionProvider + Into<ExecutionProviderDispatch>,
    ) -> Result<ExecutionProviderDispatch, String> {
        if !ep.supported_by_platform() {
            return Err(format!(
                "当前平台不支持 Vision {} 执行提供程序",
                self.name()
            ));
        }
        let available = ep
            .is_available()
            .map_err(|error| format!("检查 Vision {} 执行提供程序失败：{error}", self.name()))?;
        if !available {
            return Err(format!(
                "当前 ONNX Runtime 不提供 Vision {} 执行提供程序",
                self.name()
            ));
        }
        Ok(ep.into().error_on_failure())
    }
}

fn library_path(
    specified: Option<OsString>,
    executable: impl FnOnce() -> io::Result<PathBuf>,
) -> Result<PathBuf, String> {
    let path = match specified {
        Some(path) => PathBuf::from(path),
        None => executable()
            .map_err(|error| format!("无法获取当前可执行文件路径：{error}"))?
            .with_file_name("vision-runtime")
            .join("onnxruntime.dll"),
    };
    if !path.is_absolute() {
        return Err("MERIDIAN_VISION_ORT_DLL 必须是 ONNX Runtime 的绝对文件路径".to_owned());
    }
    if !path.is_file() {
        return Err(format!("ONNX Runtime 文件不可用：{}", path.display()));
    }
    Ok(path)
}

fn configured_library() -> Result<PathBuf, String> {
    library_path(env::var_os("MERIDIAN_VISION_ORT_DLL"), env::current_exe)
}

pub(crate) fn configured() -> bool {
    configured_library().is_ok()
}

pub(crate) fn provider() -> String {
    SESSION_PROVIDER
        .get()
        .copied()
        .unwrap_or(Provider::Cpu)
        .name()
        .to_owned()
}

pub(super) fn text_provider() -> String {
    TEXT_PROVIDER
        .get()
        .copied()
        .unwrap_or(Provider::Cpu)
        .name()
        .to_owned()
}

fn open_library(path: &Path) -> Result<Library, String> {
    // The configured runtime is an explicitly trusted native library. Its own
    // path is absolute, and on Windows its imports can use its folder or System32.
    #[cfg(windows)]
    let library = unsafe {
        use libloading::os::windows::{
            Library, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
        };
        Library::load_with_flags(
            path,
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
        .map(libloading::Library::from)
    };
    #[cfg(not(windows))]
    let library = unsafe { Library::new(path) };
    library.map_err(|error| format!("加载 ONNX Runtime 失败（{}）：{error}", path.display()))
}

fn library_api(library: &Library) -> Result<OrtApi, String> {
    // ort rc.12 can try to initialize its API while constructing a loader error.
    // Resolve the documented C entry point and verify the ABI before calling ort.
    unsafe {
        let get_api_base = library
            .get::<unsafe extern "system" fn() -> *const OrtApiBase>(b"OrtGetApiBase\0")
            .map_err(|error| format!("ONNX Runtime 缺少 OrtGetApiBase 导出：{error}"))?;
        let base = get_api_base()
            .as_ref()
            .ok_or("ONNX Runtime API 基表不可用")?;
        (base.GetApi)(ORT_API_VERSION)
            .as_ref()
            .cloned()
            .ok_or_else(|| format!("ONNX Runtime 不支持 API 版本 {ORT_API_VERSION}"))
    }
}

fn runtime_provider() -> Result<Provider, String> {
    let mut runtime = RUNTIME
        .lock()
        .map_err(|_| "ONNX Runtime 初始化锁异常".to_owned())?;
    if let Some(runtime) = runtime.as_ref() {
        return Ok(runtime.provider);
    }

    let provider = Provider::parse(env::var_os("MERIDIAN_VISION_EP").as_deref())?;
    let path = configured_library()?;
    let library = open_library(&path)?;
    let api = library_api(&library)?;
    if !ort::init().with_name("meridian-vision").commit() || !ort::set_api(api) {
        return Err("ONNX Runtime 已在进程中初始化".to_owned());
    }
    *runtime = Some(Runtime {
        provider,
        _library: library,
    });
    Ok(provider)
}

pub(crate) fn session(model: &Path) -> Result<Session, String> {
    let provider = runtime_provider()?;
    let session = open_session(model, provider)?;
    SESSION_PROVIDER.get_or_init(|| provider);
    Ok(session)
}

pub(super) fn text_session(model: &Path) -> Result<Session, String> {
    // Use the same trusted ORT library, but do not force low-frequency text
    // work onto the GPU reserved for detection. Existing setups inherit EP.
    let provider = match TEXT_PROVIDER.get() {
        Some(provider) => *provider,
        None => runtime_provider()?.for_text(env::var_os("MERIDIAN_VISION_OCR_EP").as_deref())?,
    };
    let session = open_session(model, provider)?;
    TEXT_PROVIDER.get_or_init(|| provider);
    Ok(session)
}

fn open_session(model: &Path, provider: Provider) -> Result<Session, String> {
    let metadata =
        fs::metadata(model).map_err(|error| format!("读取 ONNX 模型文件失败：{error}"))?;
    if !metadata.is_file() || !(1..=MAX_MODEL_BYTES).contains(&metadata.len()) {
        return Err("ONNX 模型必须是 512 MiB 以内的非空文件".to_owned());
    }

    let dispatch = provider.dispatch()?;
    let cpu_threads = match provider {
        Provider::Cpu => std::thread::available_parallelism()
            .map(|threads| threads.get().min(MAX_CPU_THREADS))
            .unwrap_or(1),
        Provider::Cuda | Provider::DirectMl => 1,
    };
    let session_error =
        |error: ort::Error<_>| format!("创建 Vision {} 会话失败：{error}", provider.name());
    let mut builder = Session::builder()
        .map_err(|error| format!("创建 Vision {} 会话失败：{error}", provider.name()))?
        .with_intra_threads(cpu_threads)
        .map_err(session_error)?
        .with_inter_threads(1)
        .map_err(session_error)?
        .with_intra_op_spinning(false)
        .map_err(session_error)?
        .with_parallel_execution(false)
        .map_err(session_error)?
        .with_execution_providers([dispatch])
        .map_err(session_error)?;
    if provider == Provider::DirectMl {
        builder = builder.with_memory_pattern(false).map_err(session_error)?;
    }
    builder
        .commit_from_file(model)
        .map_err(|error| format!("加载 Vision {} 模型失败：{error}", provider.name()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_device_inherits_or_overrides_the_detector_without_mutating_it() {
        let primary = Provider::DirectMl;
        assert_eq!(primary.for_text(None).unwrap(), primary);
        assert_eq!(
            primary.for_text(Some(OsStr::new("cpu"))).unwrap(),
            Provider::Cpu
        );
        assert_eq!(
            primary.for_text(Some(OsStr::new("cuda"))).unwrap(),
            Provider::Cuda
        );
        assert!(primary
            .for_text(Some(OsStr::new("unknown")))
            .unwrap_err()
            .contains("VISION_OCR_EP"));
        assert_eq!(primary.for_text(None).unwrap(), Provider::DirectMl);
    }

    #[test]
    fn provider_defaults_to_cpu_and_rejects_invalid_explicit_values() {
        assert_eq!(Provider::parse(None).unwrap(), Provider::Cpu);
        assert_eq!(
            Provider::parse(Some(OsStr::new("cpu"))).unwrap(),
            Provider::Cpu
        );
        assert_eq!(
            Provider::parse(Some(OsStr::new("cuda"))).unwrap(),
            Provider::Cuda
        );
        assert_eq!(
            Provider::parse(Some(OsStr::new("directml"))).unwrap(),
            Provider::DirectMl
        );
        assert!(Provider::parse(Some(OsStr::new(""))).is_err());
        assert!(Provider::parse(Some(OsStr::new("auto"))).is_err());
    }

    #[test]
    fn library_path_checks_only_the_override_or_the_packaged_file() {
        let folder = tempfile::tempdir().unwrap();
        let executable = folder.path().join("meridian.exe");
        let sibling = folder.path().join("onnxruntime.dll");
        let bundled = folder.path().join("vision-runtime").join("onnxruntime.dll");
        fs::write(&sibling, []).unwrap();
        assert!(library_path(None, || Ok(executable.clone())).is_err());
        fs::create_dir(bundled.parent().unwrap()).unwrap();
        fs::write(&bundled, []).unwrap();
        assert_eq!(
            library_path(None, || Ok(executable.clone())).unwrap(),
            bundled
        );
        assert_eq!(
            library_path(Some(sibling.clone().into()), || unreachable!()).unwrap(),
            sibling
        );
        assert!(library_path(Some("relative.dll".into()), || Ok(executable.clone())).is_err());
        assert!(
            library_path(Some(folder.path().join("missing.dll").into()), || Ok(
                executable
            ))
            .is_err()
        );
    }

    #[test]
    fn corrupt_runtime_returns_a_loader_error_without_calling_ort() {
        let folder = tempfile::tempdir().unwrap();
        let corrupt = folder.path().join("onnxruntime.dll");
        fs::write(&corrupt, b"not an ONNX Runtime library").unwrap();

        let error = open_library(&corrupt).unwrap_err();
        assert!(error.contains("加载 ONNX Runtime 失败"));
    }
}
