//! Deterministic yt-dlp stand-in used by the automated test-suite and demos.
//! It speaks the small subset of CLI output that Meridian consumes.

use std::env;
use std::fs;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;

fn json_escape(input: &str) -> String {
    input
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace(['\n', '\r'], " ")
}

fn last_url(args: &[String]) -> String {
    if let Some(filename) = arg_value(args, "--load-info-json") {
        assert_eq!(filename, "-");
        let raw: serde_json::Value = serde_json::from_reader(io::stdin()).unwrap();
        return raw["webpage_url"].as_str().unwrap().to_owned();
    }
    args.iter()
        .rev()
        .find(|a| a.starts_with("http://") || a.starts_with("https://"))
        .cloned()
        .unwrap_or_else(|| "https://example.com/video/demo".to_string())
}

fn arg_value(args: &[String], flag: &str) -> Option<String> {
    args.iter()
        .position(|a| a == flag)
        .and_then(|i| args.get(i + 1).cloned())
}

fn parse_info_for(url: &str) -> String {
    if let Ok(path) = env::var("FAKE_YTDLP_INFO_FILE") {
        if let Ok(content) = fs::read_to_string(path) {
            return content;
        }
    }
    if let Ok(content) = env::var("FAKE_YTDLP_INFO") {
        if !content.trim().is_empty() {
            return content;
        }
    }
    let without_query = url.split(['?', '#']).next().unwrap_or(url);
    let raw_id = without_query
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("demo");
    let id: String = raw_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let id = if id.is_empty() {
        "demo".to_string()
    } else {
        id
    };
    let no_duration = url.contains("no-duration");
    let duration = if no_duration {
        "null".to_string()
    } else {
        "95".to_string()
    };
    format!(
        "{{\"id\":\"{id}\",\"title\":\"Demo clip {id}\",\"uploader\":\"Meridian Demo\",\"extractor_key\":\"Demo\",\"duration\":{duration},\"view_count\":128,\"webpage_url\":\"{url}\",\"description\":\"A deterministic sample video generated for Meridian tests.\",\"formats\":[{{\"format_id\":\"137\",\"ext\":\"mp4\",\"height\":1080,\"width\":1920,\"fps\":30,\"vcodec\":\"avc1.640028\",\"acodec\":\"none\",\"filesize\":104857600,\"tbr\":900}},{{\"format_id\":\"22\",\"ext\":\"mp4\",\"height\":720,\"width\":1280,\"fps\":30,\"vcodec\":\"avc1.64001F\",\"acodec\":\"mp4a.40.2\",\"filesize\":52428800,\"tbr\":600}},{{\"format_id\":\"18\",\"ext\":\"mp4\",\"height\":360,\"width\":640,\"vcodec\":\"avc1\",\"acodec\":\"mp4a\",\"filesize\":12000000}}]}}",
        url = json_escape(url)
    )
}

fn dump_mode(args: &[String]) -> i32 {
    if args.iter().any(|a| a == "--version") {
        println!("2026.12.13-fake");
        return 0;
    }
    let url = last_url(args);
    if let Ok(value) = env::var("FAKE_YTDLP_PARSE_DELAY_MS") {
        if let Ok(ms) = value.parse::<u64>() {
            thread::sleep(Duration::from_millis(ms));
        }
    }
    if url.contains("network-always")
        || (url.contains("network-once")
            && env::var_os("FAKE_NETWORK_MARKER")
                .is_some_and(|path| fs::File::create_new(path).is_ok()))
    {
        eprintln!("ERROR: [demo] curl: (28) Connection timed out");
        return 1;
    }
    if url.contains("missing-dependency") {
        eprintln!("ERROR: [demo] PhantomJS not found");
        return 1;
    }
    if url.contains("rate-limited") {
        eprintln!("ERROR: [demo] HTTP Error 429: Too Many Requests");
        return 1;
    }
    if url.contains("parse-fail") {
        eprintln!("ERROR: [demo] This link cannot be parsed");
        return 1;
    }
    if url.contains("ytdlp-fail") || url.contains("lux-ok") || url.contains("youget-ok") {
        eprintln!("ERROR: [demo] yt-dlp does not support this URL");
        return 1;
    }
    if url.contains("playlist") {
        println!(
            "{{\"_type\":\"playlist\",\"id\":\"list\",\"title\":\"Playlist\",\"entries\":[]}}"
        );
        return 0;
    }
    println!("{}", parse_info_for(&url));
    0
}

fn lux_mode(args: &[String]) -> i32 {
    let url = last_url(args);
    if url.contains("slow-lux-ok") {
        thread::sleep(Duration::from_millis(1600));
    }
    if url.contains("lux-fail") || url.contains("youget-ok") {
        eprintln!("[lux] unsupported URL");
        return 1;
    }
    println!(
        "[{{\"url\":\"{url}\",\"site\":\"Demo Lux\",\"title\":\"Lux Demo Video\",\"type\":\"video\",\"streams\":{{\
         \"80\":{{\"id\":\"80\",\"quality\":\"高清 1080P\",\"size\":1200000,\"ext\":\"mp4\",\"parts\":[{{\"url\":\"https://example.invalid/v1080.mp4\",\"size\":1200000,\"ext\":\"mp4\"}}]}},\
         \"64\":{{\"id\":\"64\",\"quality\":\"高清 720P\",\"size\":800000,\"ext\":\"mp4\",\"parts\":[{{\"url\":\"https://example.invalid/v720.mp4\",\"size\":800000,\"ext\":\"mp4\"}}]}}}}}}]",
        url = json_escape(&url)
    );
    0
}

fn youget_mode(args: &[String]) -> i32 {
    let url = last_url(args);
    if url.contains("youget-fail") {
        eprintln!("[you-get] unsupported URL");
        return 1;
    }
    println!(
        "{{\"url\":\"{url}\",\"title\":\"YouGet Demo Video\",\"site\":\"Demo YouGet\",\"streams\":{{\
         \"1080\":{{\"container\":\"mp4\",\"size\":900000,\"quality\":\"1080P\",\"src\":[\"https://example.invalid/yg1080.mp4\"]}},\
         \"__default__\":{{\"container\":\"mp4\",\"size\":600000,\"quality\":\"默认\",\"src\":[\"https://example.invalid/yg.mp4\"]}}}}}}",
        url = json_escape(&url)
    );
    0
}

fn engine_download_mode(args: &[String]) -> i32 {
    let url = last_url(args);
    if url.contains("fallback-fail") {
        eprintln!("ERROR: [demo] Simulated fallback engine failure");
        return 2;
    }
    let dir = arg_value(args, "-o")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let name = arg_value(args, "-O").unwrap_or_else(|| "video".to_string());
    let _ = fs::create_dir_all(&dir);
    let final_path = dir.join(format!("{name}.mp4"));
    let content = format!("Meridian deterministic fallback media for {url}\n");
    if let Err(error) = fs::write(&final_path, content.as_bytes()) {
        eprintln!("ERROR: cannot write fallback output: {error}");
        return 3;
    }
    thread::sleep(Duration::from_millis(60));
    0
}

fn download_mode(args: &[String]) -> i32 {
    let url = last_url(args);
    // Optional deterministic grandchild used to verify process-tree
    // cancellation. It inherits nothing from stdout, so a normal EOF on
    // yt-dlp's pipes must not be mistaken for the whole tree having exited.
    if let Ok(marker) = env::var("FAKE_YTDLP_GRANDCHILD_MARKER") {
        if !marker.trim().is_empty() {
            if let Ok(exe) = env::current_exe() {
                let mut cmd = Command::new(exe);
                cmd.arg("--grandchild").arg(&marker);
                if let Ok(pidfile) = env::var("FAKE_YTDLP_GRANDCHILD_PIDFILE") {
                    if !pidfile.trim().is_empty() {
                        cmd.arg(pidfile);
                    }
                }
                let _ = cmd
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn();
            }
        }
    }
    let dir = arg_value(args, "-P")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let template = arg_value(args, "-o").unwrap_or_else(|| "video.%(ext)s".to_string());
    let ext = arg_value(args, "--merge-output-format").unwrap_or_else(|| "mp4".to_string());
    let delay = env::var("FAKE_YTDLP_DOWNLOAD_DELAY_MS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(80);
    if url.contains("retry-download-once")
        && env::var_os("FAKE_DOWNLOAD_MARKER").is_some_and(|p| fs::File::create_new(p).is_ok())
    {
        eprintln!("ERROR: HTTP Error 503: Service Unavailable");
        return 1;
    }
    let checkpoint = dir.join(template.replace("%(ext)s", &ext).replace("%%", "%") + ".part");
    let total: u64 = 1_000_000;
    let start = fs::metadata(&checkpoint).map(|m| m.len()).unwrap_or(0);
    let steps = (delay / 100).max(1);
    for i in 1..=steps {
        thread::sleep(Duration::from_millis(delay / steps));
        let downloaded = start + (total - start) * i / steps;
        if url.contains("checkpoint") {
            fs::File::create(&checkpoint)
                .unwrap()
                .set_len(downloaded)
                .unwrap();
        }
        let speed = 512_000.0;
        let eta = ((total - downloaded) as f64 / speed) as u64;
        println!("__MERIDIAN_P__|downloading|{downloaded}|{total}|NA|{speed:.1}|{eta}");
        let _ = io::stdout().flush();
    }
    if url.contains("fail-download") || env::var("FAKE_YTDLP_DOWNLOAD_FAIL").is_ok() {
        eprintln!("ERROR: [demo] Simulated network failure");
        return 2;
    }
    let _ = fs::create_dir_all(&dir);
    let filename = template.replace("%(ext)s", &ext).replace("%%", "%");
    let final_path = dir.join(filename);
    let copied = env::var("FAKE_YTDLP_COPY_FILE")
        .ok()
        .filter(|path| !path.trim().is_empty());
    if let Some(source) = copied {
        if let Err(error) = fs::copy(&source, &final_path) {
            eprintln!("ERROR: cannot copy fixture output: {error}");
            return 3;
        }
    } else {
        let content = format!("Meridian deterministic sample media for {url}\n");
        if let Err(error) = fs::write(&final_path, content.as_bytes()) {
            eprintln!("ERROR: cannot write output: {error}");
            return 3;
        }
    }
    println!("__MERIDIAN_P__|finished|{total}|{total}|{total}|NA|NA");
    println!("__MERIDIAN_FILE__|{}", final_path.display());
    let _ = io::stdout().flush();
    0
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if !args
        .iter()
        .any(|a| a == "--version" || a == "-v" || a == "--grandchild")
    {
        if let Ok(path) = env::var("FAKE_YTDLP_ARGS_FILE") {
            if !path.trim().is_empty() {
                let _ = fs::write(path, args.join("\n"));
            }
        }
    }
    if args.iter().any(|a| a == "-v") {
        println!("lux: version 0.21.0-fake");
        return;
    }
    if args.iter().any(|a| a == "--version") {
        println!("2026.12.13-fake");
        return;
    }
    if args.first().map(String::as_str) == Some("--grandchild") {
        let marker = args.get(1).cloned().unwrap_or_default();
        let pidfile = args.get(2).cloned();
        if let Some(pidfile) = pidfile {
            let _ = fs::write(pidfile, std::process::id().to_string());
        }
        // A byte per tick is independent of wall-clock resolution and
        // avoids a truncate/write race with the test's liveness check.
        for _ in 0..1000 {
            // Close each handle so Windows also publishes the new file size.
            let tick = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&marker)
                .and_then(|mut file| file.write_all(b"."));
            if tick.is_err() {
                break;
            }
            thread::sleep(Duration::from_millis(60));
        }
        return;
    }
    let code = if args.iter().any(|a| a == "--dump-single-json") {
        dump_mode(&args)
    } else if args.iter().any(|a| a == "--json") {
        youget_mode(&args)
    } else if args.iter().any(|a| a == "-j") {
        lux_mode(&args)
    } else if args.iter().any(|a| a == "-P") {
        download_mode(&args)
    } else {
        engine_download_mode(&args)
    };
    std::process::exit(code);
}
