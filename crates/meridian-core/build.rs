fn main() {
    println!("cargo:rerun-if-changed=src/modules/media/image_macos.m");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("src/modules/media/image_macos.m")
            .flag("-fobjc-arc")
            .compile("meridian_image");
        for framework in ["Foundation", "CoreGraphics", "ImageIO"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
}
