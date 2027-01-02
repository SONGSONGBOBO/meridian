use super::*;

fn output(mode: &str, encoder: &str, window_secs: u32) -> Output {
    Output {
        mode: mode.into(),
        encoder: encoder.into(),
        dir: PathBuf::new(),
        window_secs,
    }
}

fn input(protocol: &str, url: &str) -> Input {
    Input {
        protocol: protocol.into(),
        url: url.into(),
    }
}

fn args(cmd: &Command) -> Vec<String> {
    cmd.as_std()
        .get_args()
        .map(|s| s.to_string_lossy().into_owned())
        .collect()
}

#[test]
fn reject_unsafe_or_mismatched_inputs_before_spawning() {
    for (kind, url) in [
        ("hls", "file:///tmp/foo.m3u8"),
        ("http", "http://192.168.1.1:90/x"),
        ("http", "http://127.0.0.1:8080@192.168.1.1/x"),
        ("http", "http://127.0.0.1:8080\\@host/"),
        ("ts", "http://localhost:8080/a.ts"),
        ("dash", "http://127.0.0.1:0/secret"),
        ("flv", "http://127.0.0.1:8080/a\nfile"),
        ("rtp", "udp://239.0.0.1:1234"),
        ("udp", "udp://239.0.0.1:1234?localaddr=localhost"),
        ("srt", "srt://127.0.0.1:1234?mode=listener"),
        ("rtmp", "rtmp://user:secret@127.0.0.1:1935/live"),
        ("concat", "concat://a|b"),
        ("file", "file://127.0.0.1/path"),
    ] {
        let err = input(kind, url)
            .command(Path::new("ffmpeg"), None)
            .err()
            .unwrap();
        assert!(!err.contains("secret"));
    }
}

#[test]
fn pin_known_demuxers_and_constrain_generic_http() {
    for (kind, format) in [
        ("ts", "mpegts"),
        ("flv", "flv"),
        ("hls", "hls"),
        ("dash", "dash"),
        ("http", ""),
    ] {
        let cmd = input(kind, "http://[::1]:1234/stream")
            .command(Path::new("ffmpeg"), None)
            .unwrap();
        let options = args(&cmd);
        let protocols = if kind == "hls" {
            "http,tcp,crypto"
        } else {
            "http,tcp"
        };
        assert!(options
            .windows(2)
            .any(|a| a == ["-protocol_whitelist", protocols]));
        if format.is_empty() {
            let formats = options
                .windows(2)
                .find(|a| a[0] == "-format_whitelist")
                .unwrap();
            for forbidden in ["concat", "hls", "dash", "sdp", "image2"] {
                assert!(!formats[1].split(',').any(|s| s == forbidden));
            }
        } else {
            assert!(options.windows(2).any(|a| a == ["-f", format]));
        }
    }
    let cmd = input("rtsp", "rtsp://127.0.0.1:8554/live")
        .command(Path::new("ffmpeg"), None)
        .unwrap();
    assert!(args(&cmd)
        .windows(2)
        .any(|a| a == ["-rtsp_transport", "tcp"]));
}

#[test]
fn header_or_audio_or_copied_packet_is_not_a_decoded_picture() {
    let headers = "#codec_id 0: hevc\n#dimensions 0: 1280x720\n#codec_id 1: rawvideo\n#dimensions 1: 1280x720\n";
    for suffix in ["", "0,0,0,0,4096,0x99", "1,0,0,0,0,0x99"] {
        assert!(parse_streams(&format!("{headers}{suffix}"), true).is_none());
    }
    let valid = format!("{headers}1, 0, 0, 1, 1382400, 0x99\n");
    assert!(parse_streams(&valid.replace("rawvideo", "aac"), true).is_none());
    assert!(parse_streams(&valid.replace("1280x720", "1280x0"), true).is_none());
    let p = parse_streams(&valid, true).unwrap().video;
    assert_eq!((p.codec.as_str(), p.width, p.height), ("hevc", 1280, 720));
}

#[test]
fn hardware_is_explicit_and_never_uses_a_software_encoder() {
    assert_eq!(encoders(&output("hardware", "auto", 0)).unwrap(), HARDWARE);
    assert_eq!(
        encoders(&output("software", "auto", 0)).unwrap(),
        ["libx264"]
    );
    assert!(encoders(&output("hardware", "libx264", 0)).is_err());
    assert!(encoders(&output("auto", "auto", 0)).is_err());
    for &name in HARDWARE {
        let o = output("hardware", name.strip_prefix("h264_").unwrap(), 0);
        assert_eq!(encoders(&o).unwrap(), [name]);
        let mut cmd = input("ts", "http://127.0.0.1:8080/t")
            .command(Path::new("ffmpeg"), Some(name))
            .unwrap();
        transcode(&mut cmd, name);
        let options = args(&cmd);
        assert!(options.contains(&"-hwaccel".to_string()));
        assert!(options.windows(2).any(|a| a == ["-c:v", name]));
        assert!(!options.contains(&"libx264".to_string()));
    }
}

#[test]
fn limit_window_and_reject_any_non_segment_path() {
    assert_eq!(window(&output("remux", "auto", 9)), 5);
    assert_eq!(window(&output("remux", "auto", 0)), 3);
    assert_eq!(window(&output("timeshift", "auto", 1800)), 900);
    assert_eq!(window(&output("timeshift", "auto", u32::MAX)), 5400);
    assert!(segment("part00000032.m4s"));
    for name in [
        "../part00000032.m4s",
        "part0123.m4s",
        "part00000032.m4s.tmp",
        "part00000/03.m4s",
    ] {
        assert!(!segment(name));
    }
}

#[tokio::test]
async fn startup_needs_published_init_and_referenced_nonempty_segment() {
    let dir =
        std::env::temp_dir().join(format!("meridian-live-engine-test-{}", std::process::id()));
    fs::create_dir(&dir).await.unwrap();
    let index = "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:2,\npart00000032.m4s\n";
    fs::write(dir.join("index.m3u8"), index).await.unwrap();
    fs::write(dir.join("part00000032.m4s.tmp"), b"partial")
        .await
        .unwrap();
    assert!(!ready(&dir).await);
    fs::write(dir.join("init.mp4"), b"init").await.unwrap();
    fs::write(dir.join("part00000032.m4s"), b"").await.unwrap();
    assert!(!ready(&dir).await);
    fs::write(dir.join("part00000032.m4s"), b"segment")
        .await
        .unwrap();
    assert!(ready(&dir).await);
    let pending = dir.join("index.m3u8.tmp");
    fs::write(&pending, index).await.unwrap();
    finish(&dir).await;
    assert!(pending.exists());
    let completed = format!("{index}#EXTINF:2,\npart00000033.m4s\n#EXT-X-ENDLIST\n");
    fs::write(&pending, &completed).await.unwrap();
    finish(&dir).await;
    assert!(pending.exists());
    fs::write(dir.join("part00000033.m4s"), b"end")
        .await
        .unwrap();
    finish(&dir).await;
    assert!(!pending.exists());
    assert_eq!(
        fs::read_to_string(dir.join("index.m3u8")).await.unwrap(),
        completed
    );
    fs::write(dir.join("index.m3u8"), index.replace("2,", "0,"))
        .await
        .unwrap();
    assert!(!ready(&dir).await);
    assert!(prepare(&dir, false).await.is_err());
    fs::write(dir.join("unrelated"), b"keep").await.unwrap();
    prepare(&dir, true).await.unwrap();
    assert!(!ready(&dir).await);
    assert_eq!(fs::read(dir.join("unrelated")).await.unwrap(), b"keep");
    fs::remove_file(dir.join("unrelated")).await.unwrap();
    fs::remove_dir(dir).await.unwrap();
}

// Run explicitly on hosts with the full FFmpeg package. This reproduces a
// real TS-to-fMP4 failure: missing AAC conversion can leave a plausible index
// despite a nonzero exit. The only listener and clients are on loopback.
#[tokio::test]
#[ignore = "requires FFmpeg with lavfi, libx264, libx265 and AAC"]
async fn ffmpeg_remuxes_synthetic_ts_with_aac() {
    use tokio::{io::AsyncWriteExt, net::TcpListener};

    let ffmpeg = Path::new("ffmpeg");
    let mut out = output("remux", "auto", 12);
    out.dir = std::env::temp_dir().join(format!("meridian-live-ts-{}", std::process::id()));
    fs::create_dir(&out.dir).await.unwrap();
    for (encoder, codec, tag) in [("libx264", "h264", b"avc1"), ("libx265", "hevc", b"hvc1")] {
        let mut generate = Command::new(ffmpeg);
        generate
            .kill_on_drop(true)
            .args([
                "-nostdin",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=s=192x108:r=12",
            ])
            .args(["-f", "lavfi", "-i", "sine=sample_rate=48000", "-t", "4"])
            .args([
                "-c:v",
                encoder,
                "-g",
                "24",
                "-threads:v",
                "2",
                "-preset",
                "ultrafast",
            ]);
        if encoder == "libx265" {
            generate.args(["-x265-params", "pools=2:frame-threads=2:log-level=error"]);
        }
        let ts = generate
            .args(["-c:a", "aac", "-f", "mpegts", "pipe:1"])
            .output()
            .await
            .unwrap();
        assert!(ts.status.success());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let source = input(
            "ts",
            &format!("http://{}/in.ts", listener.local_addr().unwrap()),
        );
        let relay = tokio::spawn(async move {
            while let Ok((mut client, _)) = listener.accept().await {
                let mut request = [0; 4096];
                let _ = client.read(&mut request).await;
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    ts.stdout.len()
                );
                let _ = client.write_all(header.as_bytes()).await;
                let _ = client.write_all(&ts.stdout).await;
            }
        });
        let info = probe(ffmpeg, &source).await.unwrap();
        assert_eq!(
            (info.codec.as_str(), info.width, info.height),
            (codec, 192, 108)
        );
        let mut running = launch(ffmpeg, &source, &out).await.unwrap();
        assert_eq!(running.encoder, "copy");
        assert!(timeout(Duration::from_secs(10), running.child.wait())
            .await
            .unwrap()
            .unwrap()
            .success());
        finish(&out.dir).await;
        relay.abort();
        let init = fs::read(out.dir.join("init.mp4")).await.unwrap();
        assert!(init.windows(4).any(|s| s == tag));
        let decode = Command::new(ffmpeg)
            .kill_on_drop(true)
            .args([
                "-nostdin",
                "-v",
                "error",
                "-xerror",
                "-abort_on",
                "empty_output_stream",
                "-i",
            ])
            .arg(out.dir.join("index.m3u8"))
            .args(["-map", "0:V:0", "-map", "0:a:0", "-f", "null", "-"])
            .spawn()
            .unwrap();
        let decode = timeout(Duration::from_secs(10), decode.wait_with_output())
            .await
            .unwrap()
            .unwrap()
            .status;
        assert!(decode.success());
        prepare(&out.dir, true).await.unwrap();
    }
    fs::remove_dir(out.dir).await.unwrap();
}
