//! Read-only MRV1 diagnostics or a targeted BOOTSEL return. No input commands.
use meridian_pico_link::{devices, Link};
use std::{env, time::Instant};
fn main() -> Result<(), String> {
    let args = env::args().skip(1).collect::<Vec<_>>();
    let found = devices()?;
    if args.is_empty() {
        println!("{}", serde_json::to_string(&found).unwrap());
        return Ok(());
    }
    let mut link = Link::open(&args[0])?;
    if args.get(1).is_some_and(|s| s == "bootsel") {
        return link.bootsel();
    }
    let count = args
        .get(1)
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(1)
        .clamp(1, 2000);
    let mut times = Vec::new();
    let mut info = None;
    for _ in 0..count {
        let i = link.hello()?;
        times.push(i.latency_ms);
        info = Some(i);
    }
    let t = Instant::now();
    while link.poll()? < 4 {
        if t.elapsed().as_secs() > 2 {
            return Err("heartbeat".into());
        }
    }
    times.sort_by(f64::total_cmp);
    println!(
        "{}",
        serde_json::json!({"info":info,"count":count,"minMs":times[0],"medianMs":times[count/2],
        "p95Ms":times[(count*95-1)/100],"maxMs":times[count-1],"fourStatusMs":t.elapsed().as_millis()})
    );
    Ok(())
}
