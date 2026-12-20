use std::path::Path;

fn main() {
    // The frontend is embedded into the server binary. Make a clean checkout
    // compilable before `pnpm build` has produced apps/web/dist.
    let dist = Path::new("../../apps/web/dist");
    if !dist.exists() {
        let _ = std::fs::create_dir_all(dist);
    }
    let index = dist.join("index.html");
    if !index.exists() {
        let _ = std::fs::write(
            &index,
            "<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\"><title>Meridian</title><body style=\"font-family:system-ui;padding:40px\"><h1>Meridian</h1><p>Frontend bundle not built yet. Run <code>pnpm --dir apps/web build</code> and rebuild the server.</p></body></html>",
        );
    }
    println!("cargo:rerun-if-changed=../../apps/web/dist");
}

