#[cfg(windows)]
fn main() -> Result<(), String> {
    use meridian_pico_link::pad::{run, Drill};
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if args.len() != 3 || args[0] != "--own-window" {
        return Err("Expected --own-window SERIAL DRILL".into());
    }
    let drill: Drill = serde_json::from_value(serde_json::Value::String(args[2].clone()))
        .map_err(|_| "Unknown test")?;
    let result = run(args[1].clone(), drill)?;
    println!("{}", serde_json::to_string(&result).unwrap());
    Ok(())
}
#[cfg(not(windows))]
fn main() {}
