use std::{
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use cubecl::{
    config::{CacheConfig, CubeClRuntimeConfig, RuntimeConfig, autotune::AutotuneLevel},
    records::RecordLevel,
};

use crate::contract::{ensure_directory, require_directory};

const CACHE_ENV: &str = "MERIDIAN_VISION_BURN_CACHE";

pub fn configure_training(workspace: &Path) -> Result<()> {
    let root = env::var_os(CACHE_ENV);
    let cache =
        cache_directory(root.as_deref(), "train")?.unwrap_or_else(|| workspace.join("gpu-cache"));
    let level = env::var_os("CUBECL_AUTOTUNE_LEVEL");
    CubeClRuntimeConfig::set(training_config(cache, level.as_deref()));
    Ok(())
}

pub fn configure_inference() -> Result<()> {
    let root = env::var_os(CACHE_ENV);
    let cache = cache_directory(root.as_deref(), "serve")?;
    CubeClRuntimeConfig::set(inference_config(cache));
    Ok(())
}

fn cache_directory(root: Option<&OsStr>, mode: &str) -> Result<Option<PathBuf>> {
    let Some(root) = root.map(Path::new) else {
        return Ok(None);
    };
    ensure!(root.is_absolute(), "{CACHE_ENV} 必须是绝对路径");
    require_directory(root).with_context(|| format!("{CACHE_ENV} 必须指向现有普通目录"))?;
    let cache = root.join(mode);
    ensure_directory(&cache).with_context(|| format!("{CACHE_ENV} 的 {mode} 子目录不可用"))?;
    Ok(Some(cache))
}

fn training_config(cache: PathBuf, level: Option<&OsStr>) -> CubeClRuntimeConfig {
    let mut config = CubeClRuntimeConfig::default();
    config.autotune.level = if level == Some(OsStr::new("balanced")) {
        AutotuneLevel::Balanced
    } else {
        AutotuneLevel::Minimal
    };
    config.throughput.disable_probes = true;
    config.environment.path = CacheConfig::Directory(cache);
    config
}

fn inference_config(cache: Option<PathBuf>) -> CubeClRuntimeConfig {
    let mut config = CubeClRuntimeConfig::default();
    config.autotune.level = AutotuneLevel::Minimal;
    config.environment.records.level = RecordLevel::Off;
    if let Some(cache) = cache {
        config.environment.path = CacheConfig::Directory(cache);
    } else {
        config.autotune.disable_cache = true;
        config.throughput.disable_cache = true;
    }
    config
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn cache_root_requires_absolute_existing_directory_and_separates_modes() -> Result<()> {
        let root = tempfile::tempdir()?;
        let dir = root.path();
        assert!(cache_directory(None, "train")?.is_none());
        assert!(cache_directory(Some(OsStr::new("relative")), "train").is_err());
        assert!(cache_directory(Some(dir.join("missing").as_os_str()), "train").is_err());
        let train = cache_directory(Some(dir.as_os_str()), "train")?.unwrap();
        let serve = cache_directory(Some(dir.as_os_str()), "serve")?.unwrap();
        assert_eq!(train, dir.join("train"));
        assert_eq!(serve, dir.join("serve"));
        assert!(train.is_dir() && serve.is_dir());
        assert_eq!(
            cache_directory(Some(dir.as_os_str()), "train")?,
            Some(train)
        );
        fs::write(dir.join("invalid"), b"not a directory")?;
        assert!(cache_directory(Some(dir.as_os_str()), "invalid").is_err());
        Ok(())
    }

    #[test]
    fn builds_minimal_training_and_opt_in_inference_cache_configs() {
        let cache = PathBuf::from("isolated-test-cache");
        let train = training_config(cache.clone(), None);
        assert!(matches!(train.autotune.level, AutotuneLevel::Minimal));
        assert!(train.throughput.disable_probes);
        assert!(!train.autotune.disable_cache);
        assert!(matches!(train.environment.path, CacheConfig::Directory(path) if path == cache));

        let balanced = training_config(cache.clone(), Some(OsStr::new("balanced")));
        assert!(matches!(balanced.autotune.level, AutotuneLevel::Balanced));
        assert!(balanced.throughput.disable_probes);

        let uncached = inference_config(None);
        assert!(uncached.autotune.disable_cache && uncached.throughput.disable_cache);
        let cached = inference_config(Some(cache.clone()));
        assert!(!cached.autotune.disable_cache && !cached.throughput.disable_cache);
        assert!(matches!(cached.environment.path, CacheConfig::Directory(path) if path == cache));
    }
}
