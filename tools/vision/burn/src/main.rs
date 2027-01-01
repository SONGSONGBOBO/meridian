mod contract;
mod dataset;
mod gpu;
mod inference;
mod training;

use std::io::{self, Write};
use std::panic::catch_unwind;
use std::process::ExitCode;

use anyhow::Result;
use serde::Serialize;
use serde_json::json;

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let mode = args.next();
    let run: fn() -> Result<()> = match (mode.as_deref(), args.next()) {
        (Some(mode), None) if mode == "train" => training::run,
        (Some(mode), None) if mode == "serve" => inference::serve,
        _ => {
            let _ = emit_error("用法: meridian-vision-burn train|serve");
            return ExitCode::from(2);
        }
    };
    match catch_unwind(run) {
        Ok(Ok(())) => ExitCode::SUCCESS,
        Ok(Err(error)) => {
            let _ = emit_error(&format!("{error:#}"));
            ExitCode::FAILURE
        }
        Err(_) => {
            let _ = emit_error("Rust Vision worker 异常终止，请检查 stderr");
            ExitCode::FAILURE
        }
    }
}

fn emit(payload: &impl Serialize) -> Result<()> {
    let bytes = serde_json::to_vec(payload)?;
    let mut stdout = io::stdout().lock();
    stdout.write_all(&bytes)?;
    stdout.write_all(b"\n")?;
    stdout.flush()?;
    Ok(())
}

fn emit_error(error: &str) -> Result<()> {
    let message: String = error
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .take(1000)
        .collect();
    emit(&json!({"error": message.trim()}))
}
