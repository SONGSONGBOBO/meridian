use std::path::PathBuf;

fn main() {
    // The frontend is embedded into the server binary. Make a clean checkout
    // compilable before `pnpm build` has produced apps/web/dist.
    println!("cargo:rerun-if-env-changed=MERIDIAN_PACKAGE_FEATURES");
    let dist = if let Ok(selection) = std::env::var("MERIDIAN_PACKAGE_FEATURES") {
        let mut features = vec!["files"];
        for feature in ["downloads", "library", "clipboard", "books", "videos"] {
            if std::env::var_os(format!("CARGO_FEATURE_{}", feature.to_uppercase())).is_some() {
                features.push(feature);
            }
        }
        let selected = selection.split(',').collect::<Vec<_>>();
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
