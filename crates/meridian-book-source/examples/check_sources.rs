//! Offline compatibility audit. Does not open URLs, save rules or print their contents.
use meridian_book_source::{inspect, unpack, IMPORT_LIMIT};
use std::{collections::BTreeMap, fs::File, io::Read, time::Instant};

fn main() -> Result<(), String> {
    let file = std::env::args_os().nth(1).ok_or("请提供书源文件路径")?;
    let mut bytes = Vec::new();
    File::open(file)
        .and_then(|f| f.take(IMPORT_LIMIT as u64 + 1).read_to_end(&mut bytes))
        .map_err(|e| e.to_string())?;
    let sources = unpack(bytes)?;
    let mut failures = BTreeMap::<String, usize>::new();
    let mut counts = BTreeMap::<i64, (usize, usize)>::new();
    let mut failed_rows = vec![];
    let start = Instant::now();
    for (i, raw) in sources.iter().enumerate() {
        let result = inspect(raw);
        let (passed, total) = counts.entry(result.kind).or_default();
        *total += 1;
        if let Some(issue) = result.issue {
            if matches!(result.kind, 0 | 3) {
                let category = issue
                    .split(" · ")
                    .next()
                    .unwrap_or("")
                    .split_whitespace()
                    .next()
                    .unwrap_or("");
                *failures.entry(category.to_owned()).or_default() += 1;
                failed_rows.push(i);
            }
        } else {
            *passed += 1;
        }
    }
    println!(
        "{}",
        serde_json::json!({
            "compileMs": start.elapsed().as_millis(), "passedAndTotalByType":counts,
            "firstIssue":failures,"rejectedTextOrFileIndices":failed_rows
        })
    );
    Ok(())
}
