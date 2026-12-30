use std::cell::RefCell;
use std::ffi::OsString;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::availability::{
    configured_dll_path, current_machine, is_everything_process_name,
    validate_pe_architecture_reader,
};
use super::ffi::{EverythingApi, EVERYTHING_ERROR_IPC, EVERYTHING_ERROR_MEMORY, EVERYTHING_OK};
use super::query::{
    build_search_query, execute_search, literal_term, normalize_root, path_within_root, run_bounded,
};

#[derive(Debug, Clone, PartialEq, Eq)]
enum Call {
    Reset,
    SetMatchCase(bool),
    SetMatchPath(bool),
    SetRegex(bool),
    SetMax(u32),
    SetSearch(String),
    IsDbLoaded,
    Query(bool),
    NumResults,
    TotResults,
    PathSize(u32),
    PathRead(u32, usize),
}

struct MockState {
    calls: Vec<Call>,
    max: u32,
    paths: Vec<String>,
    total: Option<u32>,
    db_loaded: bool,
    query_ok: bool,
    last_error: u32,
    path_error: u32,
}

struct MockApi {
    state: RefCell<MockState>,
}

impl MockApi {
    fn new(paths: &[&str]) -> Self {
        Self {
            state: RefCell::new(MockState {
                calls: Vec::new(),
                max: u32::MAX,
                paths: paths.iter().map(|path| path.to_string()).collect(),
                total: None,
                db_loaded: true,
                query_ok: true,
                last_error: 0,
                path_error: 0,
            }),
        }
    }

    fn set_total(&self, total: u32) {
        self.state.borrow_mut().total = Some(total);
    }

    fn set_error_response(&self, db_loaded: bool, query_ok: bool, error: u32) {
        let mut state = self.state.borrow_mut();
        state.db_loaded = db_loaded;
        state.query_ok = query_ok;
        state.last_error = error;
    }

    fn calls(&self) -> Vec<Call> {
        self.state.borrow().calls.clone()
    }
}

impl EverythingApi for MockApi {
    fn set_search(&self, value: &[u16]) {
        let end = value
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(value.len());
        let text = String::from_utf16_lossy(&value[..end]);
        let mut state = self.state.borrow_mut();
        state.calls.push(Call::SetSearch(text));
    }

    fn set_match_case(&self, value: bool) {
        self.state
            .borrow_mut()
            .calls
            .push(Call::SetMatchCase(value));
    }

    fn set_match_path(&self, value: bool) {
        self.state
            .borrow_mut()
            .calls
            .push(Call::SetMatchPath(value));
    }

    fn set_regex(&self, value: bool) {
        self.state.borrow_mut().calls.push(Call::SetRegex(value));
    }

    fn set_max(&self, value: u32) {
        let mut state = self.state.borrow_mut();
        state.max = value;
        state.calls.push(Call::SetMax(value));
    }

    fn query(&self, wait: bool) -> bool {
        let mut state = self.state.borrow_mut();
        state.calls.push(Call::Query(wait));
        state.query_ok
    }

    fn last_error(&self) -> u32 {
        self.state.borrow().last_error
    }

    fn is_db_loaded(&self) -> bool {
        let mut state = self.state.borrow_mut();
        state.calls.push(Call::IsDbLoaded);
        state.db_loaded
    }

    fn num_results(&self) -> u32 {
        let mut state = self.state.borrow_mut();
        state.calls.push(Call::NumResults);
        state.paths.len().min(state.max as usize) as u32
    }

    fn tot_results(&self) -> u32 {
        let mut state = self.state.borrow_mut();
        let total = state
            .total
            .unwrap_or(state.paths.len().min(state.max as usize) as u32);
        state.calls.push(Call::TotResults);
        total
    }

    fn result_full_path(&self, index: u32, buffer: Option<&mut [u16]>) -> u32 {
        let (path, error) = {
            let state = self.state.borrow();
            (state.paths.get(index as usize).cloned(), state.path_error)
        };
        if error != 0 {
            return 0;
        }
        let Some(path) = path else {
            return 0;
        };
        let encoded = path.encode_utf16().collect::<Vec<_>>();
        let mut state = self.state.borrow_mut();
        match buffer {
            Some(buffer) => {
                let capacity = buffer.len().saturating_sub(1);
                state.calls.push(Call::PathRead(index, buffer.len()));
                let copied = encoded.len().min(capacity);
                buffer[..copied].copy_from_slice(&encoded[..copied]);
                if copied < buffer.len() {
                    buffer[copied] = 0;
                }
                copied as u32
            }
            None => {
                state.calls.push(Call::PathSize(index));
                encoded.len() as u32
            }
        }
    }

    fn reset(&self) {
        self.state.borrow_mut().calls.push(Call::Reset);
    }
}

fn pe_bytes(machine: u16, optional_magic: u16) -> Vec<u8> {
    let mut bytes = vec![0u8; 0x200];
    bytes[0..2].copy_from_slice(&0x5a4du16.to_le_bytes());
    bytes[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
    bytes[0x80..0x84].copy_from_slice(b"PE\0\0");
    bytes[0x84..0x86].copy_from_slice(&machine.to_le_bytes());
    bytes[0x98..0x9a].copy_from_slice(&optional_magic.to_le_bytes());
    bytes
}

#[test]
fn configured_dll_path_requires_a_local_absolute_dll() {
    assert!(configured_dll_path(None).is_err());
    assert!(configured_dll_path(Some(OsString::from(""))).is_err());
    assert!(configured_dll_path(Some(OsString::from("Everything64.dll"))).is_err());
    assert!(configured_dll_path(Some(OsString::from(r"C:Everything64.dll"))).is_err());
    assert!(configured_dll_path(Some(OsString::from(r"C:\Tools\Everything64.txt"))).is_err());
    assert!(configured_dll_path(Some(OsString::from(r"\\server\share\Everything64.dll"))).is_err());
    assert!(configured_dll_path(Some(OsString::from(
        r"\\?\UNC\server\share\Everything64.dll"
    )))
    .is_err());
    assert!(configured_dll_path(Some(OsString::from(r"\\.\pipe\Everything64.dll"))).is_err());
    assert_eq!(
        configured_dll_path(Some(OsString::from(r"C:\Tools\Everything64.dll"))).unwrap(),
        PathBuf::from(r"C:\Tools\Everything64.dll")
    );
    assert_eq!(
        configured_dll_path(Some(OsString::from(r"\\?\C:\Tools\Everything64.dll"))).unwrap(),
        PathBuf::from(r"C:\Tools\Everything64.dll")
    );
}

#[test]
fn pe_architecture_matches_the_current_process() {
    let (machine, magic, _) = current_machine().unwrap();
    let valid = pe_bytes(machine, magic);
    assert!(validate_pe_architecture_reader(&mut Cursor::new(valid)).is_ok());

    let wrong_machine = pe_bytes(machine.wrapping_add(2), magic);
    let error = validate_pe_architecture_reader(&mut Cursor::new(wrong_machine)).unwrap_err();
    assert!(error.contains("位数不匹配"));

    let wrong_magic = pe_bytes(machine, magic.wrapping_add(1));
    let error = validate_pe_architecture_reader(&mut Cursor::new(wrong_magic)).unwrap_err();
    assert!(error.contains("可选头类型"));

    assert!(validate_pe_architecture_reader(&mut Cursor::new(b"MZ".to_vec())).is_err());
}

#[test]
fn verbatim_drive_roots_are_normalized_before_character_validation() {
    let root = normalize_root(Path::new(r"\\?\D:\Work\Share\..\Share")).unwrap();
    assert_eq!(root.display, r"D:\Work\Share\");
    assert!(path_within_root(
        Path::new(r"d:\work\share\docs\Report.pdf"),
        &root
    ));
    assert!(path_within_root(
        Path::new(r"\\?\D:\Work\Share\docs\Report.pdf"),
        &root
    ));
    assert!(!path_within_root(Path::new(r"D:\Work\Share"), &root));
    assert!(!path_within_root(
        Path::new(r"D:\Work\Share2\Report.pdf"),
        &root
    ));
    assert!(!path_within_root(
        Path::new(r"D:\Work\..\Secret.txt"),
        &root
    ));
    assert!(!path_within_root(Path::new(r"relative\Report.pdf"), &root));
    assert!(normalize_root(Path::new(r"C:\bad?root")).is_err());
}

#[test]
fn query_escapes_every_syntax_character_and_confines_the_root() {
    let root = normalize_root(Path::new(r"C:\Program Files\Share")).unwrap();
    assert_eq!(
        build_search_query(&root, "report"),
        r##"path:"C:\Program Files\Share\" nopath:nowildcards:"report""##
    );
    assert_eq!(
        literal_term(r#"a"b*?|!<>#&:\c"#),
        r##"nopath:nowildcards:"a"quot:"b"#42:#63:#124:#33:#60:#62:#35:#38:#58:#92:"c""##
    );
    assert_eq!(literal_term(r#""*?"#), "nopath:nowildcards:quot:#42:#63:");
}

#[test]
fn process_names_only_accept_everything_clients() {
    let encode =
        |name: &str| -> Vec<u16> { name.encode_utf16().chain(std::iter::once(0)).collect() };
    assert!(is_everything_process_name(&encode("Everything.exe")));
    assert!(is_everything_process_name(&encode("EVERYTHING64.EXE")));
    assert!(is_everything_process_name(&encode("everything32.exe")));
    assert!(!is_everything_process_name(&encode("not-everything.exe")));
    assert!(!is_everything_process_name(&encode("Everything.exe.bak")));
}

#[test]
fn mock_search_sets_safe_query_bounds_and_filters_results() {
    let root = normalize_root(Path::new(r"C:\Work\Share")).unwrap();
    let api = MockApi::new(&[
        r"C:\Work\Share\docs\Report.pdf",
        r"C:\Work\Share2\Secret.pdf",
        r"C:\Work\Share",
        r"c:\work\share\docs\REPORT.pdf",
    ]);
    api.set_total(9);
    let (paths, truncated) = execute_search(&api, &root, "Report", 10).unwrap();
    assert_eq!(paths, vec![PathBuf::from(r"C:\Work\Share\docs\Report.pdf")]);
    assert!(truncated);

    let calls = api.calls();
    assert_eq!(calls.first(), Some(&Call::Reset));
    assert_eq!(calls.last(), Some(&Call::Reset));
    assert!(calls.contains(&Call::SetMatchCase(false)));
    assert!(calls.contains(&Call::SetMatchPath(false)));
    assert!(calls.contains(&Call::SetRegex(false)));
    assert!(calls.contains(&Call::SetMax(10)));
    assert!(calls.contains(&Call::SetSearch(
        r#"path:"C:\Work\Share\" nopath:nowildcards:"Report""#.to_string()
    )));
    assert!(calls.contains(&Call::IsDbLoaded));
    assert!(calls.contains(&Call::Query(true)));
    assert!(calls.contains(&Call::PathSize(0)));
    let buffer_len = r"C:\Work\Share\docs\Report.pdf".encode_utf16().count() + 1;
    assert!(calls.contains(&Call::PathRead(0, buffer_len)));
    assert!(!calls
        .iter()
        .any(|call| matches!(call, Call::PathSize(4) | Call::PathRead(4, _))));
}

#[test]
fn mock_search_honors_result_cap_and_reports_truncation() {
    let root = normalize_root(Path::new(r"C:\Work\Share")).unwrap();
    let api = MockApi::new(&[
        r"C:\Work\Share\a.txt",
        r"C:\Work\Share\b.txt",
        r"C:\Work\Share\c.txt",
        r"C:\Work\Share\d.txt",
    ]);
    api.set_total(40);
    let (paths, truncated) = execute_search(&api, &root, "txt", 2).unwrap();
    assert_eq!(paths.len(), 2);
    assert!(truncated);
    assert!(api.calls().contains(&Call::SetMax(2)));
    assert!(!api
        .calls()
        .iter()
        .any(|call| matches!(call, Call::PathSize(2))));
}

#[test]
fn mock_search_surfaces_ipc_database_and_query_errors() {
    let root = normalize_root(Path::new(r"C:\Work\Share")).unwrap();
    let ipc = MockApi::new(&[]);
    ipc.set_error_response(false, true, EVERYTHING_ERROR_IPC);
    let error = execute_search(&ipc, &root, "x", 10).unwrap_err();
    assert!(error.contains("IPC"));
    assert!(!ipc.calls().contains(&Call::Query(true)));
    assert_eq!(ipc.calls().last(), Some(&Call::Reset));

    let loading = MockApi::new(&[]);
    loading.set_error_response(false, true, EVERYTHING_OK);
    let error = execute_search(&loading, &root, "x", 10).unwrap_err();
    assert!(error.contains("尚未加载"));

    let failed = MockApi::new(&[]);
    failed.set_error_response(true, false, EVERYTHING_ERROR_MEMORY);
    let error = execute_search(&failed, &root, "x", 10).unwrap_err();
    assert!(error.contains("内存"));
    assert_eq!(failed.calls().last(), Some(&Call::Reset));
}

#[test]
fn bounded_search_times_out_and_rejects_overlapping_queries() {
    let (done_sender, done_receiver) = std::sync::mpsc::sync_channel(1);
    let timed_out = run_bounded(Duration::from_millis(20), move || {
        std::thread::sleep(Duration::from_millis(80));
        let _ = done_sender.send(());
        Ok((Vec::new(), false))
    });
    assert!(timed_out.unwrap_err().contains("超时"));

    let overlapping = run_bounded(Duration::from_millis(20), || Ok((Vec::new(), false)));
    assert!(overlapping.unwrap_err().contains("正在进行"));

    done_receiver.recv_timeout(Duration::from_secs(1)).unwrap();
    std::thread::sleep(Duration::from_millis(20));
    assert!(run_bounded(Duration::from_secs(1), || Ok((Vec::new(), false))).is_ok());
}
