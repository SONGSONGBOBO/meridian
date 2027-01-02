//! One read-only handshake followed by a minute of unsolicited ready frames.
use meridian_pico_link::Link;
use std::{env, time::Instant};

fn main() -> Result<(), String> {
    let serial = env::args().nth(1).ok_or("Missing device serial")?;
    let mut link = Link::open(&serial)?;
    let info = link.hello()?;
    let mut times = Vec::with_capacity(241);
    let start = Instant::now();
    while times.len() < 241 {
        if start.elapsed().as_secs() > 70 {
            return Err("Heartbeat test timed out".into());
        }
        let seq = usize::from(link.poll()?);
        if seq == times.len() {
            continue;
        }
        if seq != times.len() + 1 {
            return Err(format!(
                "Sequence gap: expected {}, received {seq}",
                times.len() + 1
            ));
        }
        times.push(start.elapsed().as_secs_f64() * 1000.0);
    }
    link.stop();
    let mut gaps = times.windows(2).map(|p| p[1] - p[0]).collect::<Vec<_>>();
    gaps.sort_by(f64::total_cmp);
    println!(
        "{}",
        serde_json::json!({"firmware":info.firmware,"port":info.device.port,"statusFrames":times.len(),
        "durationMs":times[240]-times[0],"minMs":gaps[0],"medianMs":gaps[120],"p95Ms":gaps[227],"maxMs":gaps[239]})
    );
    Ok(())
}
