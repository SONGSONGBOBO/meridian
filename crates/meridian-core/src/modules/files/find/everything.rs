mod availability;
mod ffi;
mod query;

#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};

/// Reports only local preconditions: configured local DLL path, matching PE
/// architecture, and a running Everything process. It never loads the DLL and
/// does not claim that Everything IPC is currently ready.
pub fn available() -> bool {
    availability::check_available().is_ok()
}

pub fn search(root: &Path, query: &str, limit: usize) -> Result<(Vec<PathBuf>, bool), String> {
    query::search(root, query, limit)
}
