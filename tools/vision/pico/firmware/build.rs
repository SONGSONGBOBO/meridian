use std::{env, fs, path::PathBuf};
fn main() {
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    // The cortex-m runtime names its code region FLASH even in SRAM builds.
    // Always reserve the first 192 KiB of SRAM for the RAM image, including .data LMA.
    // Limit persistent builds to the first 192 KiB of external flash too.
    let origin = if env::var_os("CARGO_FEATURE_FLASH").is_some() {
        "0x10000000"
    } else {
        "0x20000000"
    };
    let memory = format!(
        r#"
MEMORY {{
  FLASH : ORIGIN = {origin}, LENGTH = 192K
  RAM : ORIGIN = 0x20030000, LENGTH = 328K
}}
SECTIONS {{
    .start_block : ALIGN(4) {{
        KEEP(*(.start_block));
    }} > FLASH
}} INSERT AFTER .vector_table;
_stext = ALIGN(ADDR(.start_block) + SIZEOF(.start_block), 32);
ASSERT(SIZEOF(.start_block) > 0, "RP2350 image definition missing");
"#
    );
    fs::write(out.join("memory.x"), memory).unwrap();
    println!("cargo:rustc-link-search={}", out.display());
    println!("cargo:rustc-link-arg=--nmagic");
    println!("cargo:rustc-link-arg=-Tlink.x");
    println!("cargo:rerun-if-changed=build.rs");
}
