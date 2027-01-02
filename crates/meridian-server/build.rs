use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-env-changed=MERIDIAN_VISION_PROFILE");
    println!("cargo:rustc-check-cfg=cfg(vision_without_python)");
    let profile = std::env::var("MERIDIAN_VISION_PROFILE").unwrap_or_default();
    match profile.as_str() {
        "label" | "inference" | "runtime" | "train-rust" => {
            println!("cargo:rustc-cfg=vision_without_python");
        }
        "" | "legacy" | "train-python" | "full" => {}
        _ => panic!("unknown MERIDIAN_VISION_PROFILE"),
    }
    if !profile.is_empty() && std::env::var_os("CARGO_FEATURE_VISION").is_some() {
        let onnx = std::env::var_os("CARGO_FEATURE_VISION_ONNX").is_some();
        let burn = std::env::var_os("CARGO_FEATURE_VISION_BURN").is_some();
        assert_eq!(
            onnx,
            matches!(profile.as_str(), "inference" | "runtime" | "full"),
            "Vision profile and ONNX features differ"
        );
        assert_eq!(
            burn,
            matches!(profile.as_str(), "train-rust" | "full"),
            "Vision profile and Burn features differ"
        );
    }
    // The frontend is embedded into the server binary. Make a clean checkout
    // compilable before `pnpm build` has produced apps/web/dist.
    println!("cargo:rerun-if-env-changed=MERIDIAN_PACKAGE_FEATURES");
    let dist = if let Ok(selection) = std::env::var("MERIDIAN_PACKAGE_FEATURES") {
        let selected = selection.split(',').collect::<Vec<_>>();
        let selected_standalone = selected.len() == 1 && selected[0] == "vision";
        let compiled_standalone = std::env::var_os("CARGO_FEATURE_VISION_STANDALONE").is_some();
        assert_eq!(
            selected_standalone, compiled_standalone,
            "Web and Rust standalone vision mode differs"
        );
        if selected_standalone {
            assert!(
                std::env::var_os("CARGO_FEATURE_VISION").is_some(),
                "Standalone vision requires the vision feature"
            );
            for feature in [
                "downloads",
                "library",
                "clipboard",
                "books",
                "videos",
                "mail",
                "music",
                "everything",
            ] {
                assert!(
                    std::env::var_os(format!("CARGO_FEATURE_{}", feature.to_uppercase())).is_none(),
                    "Standalone vision cannot include {feature}"
                );
            }
            PathBuf::from("../../.scratch/package-web/vision")
        } else {
            let mut features = vec!["files"];
            for feature in [
                "downloads",
                "library",
                "clipboard",
                "books",
                "videos",
                "mail",
                "music",
                "vision",
            ] {
                if std::env::var_os(format!("CARGO_FEATURE_{}", feature.to_uppercase())).is_some() {
                    features.push(feature);
                }
            }
            let selected_everything = selected.contains(&"everything");
            let compiled_everything = std::env::var_os("CARGO_FEATURE_EVERYTHING").is_some();
            assert_eq!(
                selected_everything, compiled_everything,
                "Web and Rust backend features differ"
            );
            let selected_ui = selected
                .into_iter()
                .filter(|feature| *feature != "everything")
                .collect::<Vec<_>>();
            assert_eq!(selected_ui, features, "Web and Rust features differ");
            PathBuf::from("../../.scratch/package-web").join(features.join("-"))
        }
    } else {
        PathBuf::from("../../apps/web/dist")
    };
    if !dist.exists() {
        let _ = std::fs::create_dir_all(&dist);
    }
    let index = dist.join("index.html");
    if std::env::var("PROFILE").as_deref() == Ok("release") {
        let html = std::fs::read_to_string(&index).unwrap_or_default();
        let entry = html
            .split("src=\"/")
            .skip(1)
            .filter_map(|part| part.split('"').next())
            .find(|p| p.starts_with("assets/") && p.ends_with(".js"));
        assert!(
            entry.is_some_and(|p| dist.join(p).is_file()),
            "Missing built web assets. Run pnpm build:web before building a release."
        );
    }
    if !index.exists() {
        let _ = std::fs::write(
            &index,
            "<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\"><title>Meridian</title><body style=\"font-family:system-ui;padding:40px\"><h1>Meridian</h1><p>Frontend bundle not built yet. Run <code>pnpm --dir apps/web build</code> and rebuild the server.</p></body></html>",
        );
    }
    println!("cargo:rerun-if-changed={}", dist.display());
    // RustEmbed requires a string literal. Isolate custom releases from the
    // ordinary dev build so repackaging never leaves a reduced UI in web/dist.
    let out = PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    std::fs::write(
        out.join("web_assets.rs"),
        format!("#[derive(RustEmbed)] #[folder = {dist:?}] struct WebAssets;"),
    )
    .unwrap();
}
